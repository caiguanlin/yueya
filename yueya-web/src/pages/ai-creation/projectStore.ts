import { useSyncExternalStore } from 'react'
import { aiCreationApi } from '../../api/aiCreation'
import {
  assignContentCodes,
  buildReadmeTxt,
  clampAuxConfig,
  computeAtlasSize,
  computeOidRegions,
  getPaperSizeMm,
  MINDMAP_HEIGHT,
  MINDMAP_WIDTH,
  renderMindmapToCanvas,
  sanitizeBundlePrefix,
  sliceAtlasRects,
} from './mindmapEngine'
import {
  AI_CREATION_TYPE_LABEL,
  DEFAULT_AI_AUX,
  type AiAuxConfig,
  type AiCreationProject,
  type AiVoiceName,
  type MappingFile,
  type MindmapBox,
  type RuntimeBundle,
  type TopicExpansion,
} from './types'
import { buildZipBlob, readZipEntries, type ZipEntryInput } from './zipBuilder'

export { sanitizeBundlePrefix }

export const STORAGE_KEY = 'aiCreationProjects:v1'
export const INTERRUPTED_ERROR = '制作过程被页面刷新或重启中断，请点击重新制作'

// ---------------------------------------------------------------- 纯列表索引与状态机函数

export function generateProjectId(now: number = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  return `ai-${now}-${rand}`
}

export function loadProjects(storage?: Pick<Storage, 'getItem'> | null): AiCreationProject[] {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!store) return []
  try {
    const raw = store.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is AiCreationProject => Boolean(item && typeof item === 'object' && typeof item.id === 'string'))
  } catch {
    return []
  }
}

export function saveProjects(
  projects: AiCreationProject[],
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!store) return
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(projects))
  } catch {
    // 按规格静默吞掉写索引错误（如配额不足）
  }
}

export function recoverInterruptedProjects(
  projects: AiCreationProject[],
  now: number = Date.now(),
): { projects: AiCreationProject[]; changed: boolean } {
  let changed = false
  const next = projects.map((p) => {
    if (p.status !== 'processing') return p
    changed = true
    const updated: AiCreationProject = {
      ...p,
      status: 'failed',
      error: INTERRUPTED_ERROR,
      updatedAt: now,
    }
    delete updated.stage
    return updated
  })
  return { projects: next, changed }
}

export function createProjectRecord(
  params: {
    llmModelId?: string
    imageModelId?: string
    topic: string
    ttsVoice: AiVoiceName
    ttsSpeed: number
    aux?: Partial<AiAuxConfig>
  },
  now: number = Date.now(),
): AiCreationProject {
  const title = params.topic.trim()
  if (!title) {
    throw new Error('请输入主题词')
  }
  return {
    id: generateProjectId(now),
    type: 'mindmap',
    title,
    llmModelId: params.llmModelId,
    imageModelId: params.imageModelId,
    voiceMode: 'tts',
    ttsVoice: params.ttsVoice,
    ttsSpeed: params.ttsSpeed,
    aux: clampAuxConfig(params.aux ?? DEFAULT_AI_AUX),
    status: 'processing',
    createdAt: now,
    updatedAt: now,
  }
}

/** 区分大小写的搜索过滤：仅匹配 title 或中文类型名「一词百练」。 */
export function filterProjects(projects: AiCreationProject[], query: string): AiCreationProject[] {
  const q = query.trim()
  if (!q) return projects
  return projects.filter((p) => p.title.includes(q) || AI_CREATION_TYPE_LABEL.includes(q))
}

/** 本地时区 YYYY-MM-DD HH:mm 格式化。 */
export function formatProjectTime(ts: number): string {
  const d = new Date(ts)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ---------------------------------------------------------------- 二进制与媒体工具

function stripDataUrlPrefix(input: string): string {
  const idx = input.indexOf(',')
  return idx >= 0 ? input.slice(idx + 1) : input
}

function base64ToUint8Array(base64OrDataUrl: string): Uint8Array {
  const clean = stripDataUrlPrefix(base64OrDataUrl).replace(/\s+/g, '')
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  const buf = await blob.arrayBuffer()
  return new Uint8Array(buf)
}

function decodeImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('插画素材加载失败'))
    img.src = src
  })
}

function readImagePixels(img: HTMLImageElement): { pixels: Uint8ClampedArray | null; width: number; height: number } {
  const width = img.naturalWidth || img.width
  const height = img.naturalHeight || img.height
  try {
    const c = document.createElement('canvas')
    c.width = width
    c.height = height
    const ctx = c.getContext('2d')
    if (!ctx) return { pixels: null, width, height }
    ctx.drawImage(img, 0, 0, width, height)
    const imgData = ctx.getImageData(0, 0, width, height)
    return { pixels: imgData.data, width, height }
  } catch {
    return { pixels: null, width, height }
  }
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('导出导图 PNG 失败'))
    }, 'image/png')
  })
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

function normalizeMappingBox(raw: Record<string, unknown>, fallbackId: number): MindmapBox | null {
  const bbox = (raw.bbox && typeof raw.bbox === 'object' ? raw.bbox : null) as Record<string, unknown> | null
  const x = Number(raw.x ?? bbox?.x)
  const y = Number(raw.y ?? bbox?.y)
  const w = Number(raw.w ?? bbox?.w)
  const h = Number(raw.h ?? bbox?.h)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
    return null
  }
  const id = Number.isFinite(Number(raw.id)) ? Number(raw.id) : fallbackId
  const contentCode = Number.isFinite(Number(raw.contentCode)) ? Number(raw.contentCode) : undefined
  return {
    id,
    x,
    y,
    w,
    h,
    label: String(raw.label ?? ''),
    branch: String(raw.branch ?? ''),
    sentence: String(raw.sentence ?? ''),
    contentCode,
    audio: typeof raw.audio === 'string' ? raw.audio : contentCode ? `${contentCode}.mp3` : undefined,
    bbox: { x, y, w, h },
  }
}

function parseMappingJson(rawText: string, fallbackTopic: string): MappingFile {
  const parsed = JSON.parse(rawText) as Record<string, unknown>
  const rawBoxes = Array.isArray(parsed.boxes) ? parsed.boxes : []
  const boxes: MindmapBox[] = []
  for (let i = 0; i < rawBoxes.length; i++) {
    const item = rawBoxes[i]
    if (item && typeof item === 'object') {
      const normalized = normalizeMappingBox(item as Record<string, unknown>, i + 1)
      if (normalized) boxes.push(normalized)
    }
  }
  const rawOid = (parsed.oid && typeof parsed.oid === 'object' ? parsed.oid : {}) as Record<string, unknown>
  const rawTts = (parsed.tts && typeof parsed.tts === 'object' ? parsed.tts : {}) as Record<string, unknown>
  const rawImg = (parsed.image && typeof parsed.image === 'object' ? parsed.image : {}) as Record<string, unknown>
  return {
    topic: typeof parsed.topic === 'string' && parsed.topic ? parsed.topic : fallbackTopic,
    image: {
      width: Number(rawImg.width) || MINDMAP_WIDTH,
      height: Number(rawImg.height) || MINDMAP_HEIGHT,
    },
    oid: {
      enabled: typeof rawOid.enabled === 'boolean' ? rawOid.enabled : true,
      dpi: Number(rawOid.dpi) || 600,
      dotSize: Number(rawOid.dotSize) || 2,
      entryCode: Number(rawOid.entryCode) || 56001,
      contentStartCode: Number(rawOid.contentStartCode) || 25001,
      paper: typeof rawOid.paper === 'string' ? rawOid.paper : 'A4',
      orientation: typeof rawOid.orientation === 'string' ? rawOid.orientation : 'portrait',
      assetDir: typeof rawOid.assetDir === 'string' ? rawOid.assetDir : undefined,
      paperMm:
        rawOid.paperMm && typeof rawOid.paperMm === 'object'
          ? (rawOid.paperMm as { w: number; h: number })
          : undefined,
    },
    tts: {
      voice: typeof rawTts.voice === 'string' ? rawTts.voice : 'Bella',
      speed: Number(rawTts.speed) || 1,
    },
    boxes,
    branches: Array.isArray(parsed.branches) ? (parsed.branches as MappingFile['branches']) : undefined,
    patternTopic: typeof parsed.patternTopic === 'string' ? parsed.patternTopic : undefined,
  }
}

// ---------------------------------------------------------------- 模块级持久化 Store

export interface AiCreationState {
  projects: AiCreationProject[]
  activeProjectId: string | null
  isOpen: boolean
  bundles: Record<string, RuntimeBundle>
  coverUrls: Record<string, string>
  playingBoxId: number | null
  playingProjectId: string | null
  playbackMessage: string | null
}

function createEmptyBundle(projectId: string, runId: number, topic: string): RuntimeBundle {
  return {
    projectId,
    runId,
    topic,
    expansion: null,
    coverBlob: null,
    coverUrl: null,
    boxes: [],
    mapping: null,
    overlayUrl: null,
    printOverlayDataUrl: null,
    pdfBytes: null,
    audioUrls: {},
    audioBase64Map: {},
    zipBlob: null,
    zipFilename: `${sanitizeBundlePrefix(topic)}-一词百练.zip`,
    bundleReady: false,
    restoredFromDisk: false,
    busyAction: null,
  }
}

let initialized = false
const runCounters = new Map<string, number>()
const coverLoadingSet = new Set<string>()
const restoringMap = new Map<string, Promise<RuntimeBundle | null>>()
const listeners = new Set<() => void>()

let currentAudio: HTMLAudioElement | null = null
let currentTempAudioUrl: string | null = null
let audioPlaySeq = 0

let state: AiCreationState = {
  projects: [],
  activeProjectId: null,
  isOpen: false,
  bundles: {},
  coverUrls: {},
  playingBoxId: null,
  playingProjectId: null,
  playbackMessage: null,
}

function emit() {
  for (const fn of listeners) fn()
}

function setState(updater: (prev: AiCreationState) => AiCreationState) {
  state = updater(state)
  emit()
}

function ensureInitialized() {
  if (initialized) return
  initialized = true
  const loaded = loadProjects()
  const { projects, changed } = recoverInterruptedProjects(loaded)
  if (changed) {
    saveProjects(projects)
  }
  state = {
    ...state,
    projects,
  }
}

function nextRunId(projectId: string): number {
  const next = (runCounters.get(projectId) ?? 0) + 1
  runCounters.set(projectId, next)
  return next
}

function isCurrentRun(projectId: string, runId: number): boolean {
  return (runCounters.get(projectId) ?? 0) === runId && state.projects.some((p) => p.id === projectId)
}

function patchProject(projectId: string, patch: Partial<AiCreationProject>, clearKeys?: ('stage' | 'error')[]): void {
  let updated = false
  const nextProjects = state.projects.map((p) => {
    if (p.id !== projectId) return p
    updated = true
    const merged: AiCreationProject = {
      ...p,
      ...patch,
      updatedAt: Date.now(),
    }
    if (clearKeys) {
      for (const k of clearKeys) {
        delete merged[k]
      }
    }
    return merged
  })
  if (!updated) return
  saveProjects(nextProjects)
  setState((prev) => ({ ...prev, projects: nextProjects }))
}

function updateBundle(projectId: string, updater: (prev: RuntimeBundle) => RuntimeBundle): void {
  setState((prev) => {
    const project = prev.projects.find((p) => p.id === projectId)
    const existing =
      prev.bundles[projectId] ??
      createEmptyBundle(projectId, runCounters.get(projectId) ?? 0, project?.title ?? '')
    return {
      ...prev,
      bundles: {
        ...prev.bundles,
        [projectId]: updater(existing),
      },
    }
  })
}

function revokeBundleUrls(bundle?: RuntimeBundle | null) {
  if (!bundle) return
  if (bundle.coverUrl && bundle.coverUrl.startsWith('blob:')) {
    URL.revokeObjectURL(bundle.coverUrl)
  }
  for (const url of Object.values(bundle.audioUrls)) {
    if (url.startsWith('blob:')) {
      URL.revokeObjectURL(url)
    }
  }
}

function stopAudioInternal(message: string | null = null) {
  audioPlaySeq++
  if (currentAudio) {
    currentAudio.onended = null
    currentAudio.onerror = null
    currentAudio.pause()
    currentAudio = null
  }
  if (currentTempAudioUrl) {
    URL.revokeObjectURL(currentTempAudioUrl)
    currentTempAudioUrl = null
  }
  if (state.playingBoxId !== null || state.playingProjectId !== null || state.playbackMessage !== message) {
    setState((prev) => ({
      ...prev,
      playingBoxId: null,
      playingProjectId: null,
      playbackMessage: message,
    }))
  }
}

// ---------------------------------------------------------------- 核心管线与操作

async function runGenerationPipeline(projectId: string, runId: number): Promise<void> {
  const getProject = () => state.projects.find((p) => p.id === projectId)
  const project = getProject()
  if (!project || !isCurrentRun(projectId, runId)) return

  const aux = clampAuxConfig(project.aux)

  const checkAlive = () => {
    if (!isCurrentRun(projectId, runId)) {
      throw new Error('__ABORTED_RUN__')
    }
  }

  try {
    // 1. 拓展主题词表
    patchProject(projectId, { status: 'processing', stage: '正在拓展主题词表...' }, ['error'])
    const expansion = await aiCreationApi.expand(project.title, 7, project.llmModelId)
    checkAlive()
    if (!expansion || !Array.isArray(expansion.branches) || expansion.branches.length === 0) {
      throw new Error('AI 未返回分支')
    }
    const allLabels = expansion.branches.flatMap((b) => b.items ?? [])
    if (allLabels.length === 0) {
      throw new Error('没有可绘制的标签')
    }

    // 2. 生成插画图集
    patchProject(projectId, { stage: '正在生成插画图集...' })
    const atlasSpec = computeAtlasSize(allLabels.length)
    const atlasRes = await aiCreationApi.generateAtlas({
      modelConfigId: project.imageModelId,
      topic: project.title,
      labels: allLabels,
      width: atlasSpec.width,
      height: atlasSpec.height,
      cols: atlasSpec.cols,
      rows: atlasSpec.rows,
    })
    checkAlive()
    if (!atlasRes?.imageDataUrl) {
      throw new Error('未返回插画图集数据')
    }

    // 3. 绘制 900x1600 思维导图
    patchProject(projectId, { stage: '正在绘制思维导图...' })
    const atlasImg = await decodeImageElement(atlasRes.imageDataUrl)
    checkAlive()
    const { pixels, width: iw, height: ih } = readImagePixels(atlasImg)
    const rects = sliceAtlasRects(pixels, iw, ih, atlasSpec.cols, atlasSpec.rows)

    const canvas = document.createElement('canvas')
    const layout = renderMindmapToCanvas(canvas, expansion, project.title, atlasImg, rects)
    const coverBlob = await canvasToPngBlob(canvas)
    const coverDataUrl = canvas.toDataURL('image/png')
    const coverPngBytes = await blobToUint8Array(coverBlob)
    checkAlive()

    const mappedBoxes = assignContentCodes(layout.boxes, aux)
    const codeById = new Map<number, MindmapBox>()
    for (const mb of mappedBoxes) {
      codeById.set(mb.id, mb)
    }
    const mergedBoxes: MindmapBox[] = layout.boxes.map((box) => {
      const m = codeById.get(box.id)
      return m
        ? { ...box, contentCode: m.contentCode, audio: m.audio, bbox: { x: box.x, y: box.y, w: box.w, h: box.h } }
        : { ...box, bbox: { x: box.x, y: box.y, w: box.w, h: box.h } }
    })

    const coverUrl = URL.createObjectURL(coverBlob)
    updateBundle(projectId, (prev) => {
      if (prev.coverUrl && prev.coverUrl.startsWith('blob:')) URL.revokeObjectURL(prev.coverUrl)
      return {
        ...prev,
        runId,
        topic: project.title,
        expansion,
        coverBlob,
        coverUrl,
        boxes: mergedBoxes,
      }
    })
    setState((prev) => ({
      ...prev,
      coverUrls: { ...prev.coverUrls, [projectId]: coverUrl },
    }))

    // 4. 生成点读码层
    patchProject(projectId, { stage: '正在生成点读码层...' })
    let printOverlayDataUrl: string | null = null
    let previewOverlayUrl: string | null = null
    if (aux.enabled) {
      const printSpec = computeOidRegions(mappedBoxes, aux, 'print')
      const previewSpec = computeOidRegions(mappedBoxes, aux, 'preview')
      const [printRes, previewRes] = await Promise.all([
        aiCreationApi.renderOidOverlay({
          width: printSpec.width,
          height: printSpec.height,
          dpi: aux.dpi,
          dotSize: aux.dotSize,
          regions: printSpec.regions,
        }),
        aiCreationApi.renderOidOverlay({
          width: previewSpec.width,
          height: previewSpec.height,
          dpi: aux.dpi,
          dotSize: aux.dotSize,
          regions: previewSpec.regions,
        }),
      ])
      checkAlive()
      printOverlayDataUrl = printRes.imageDataUrl
      previewOverlayUrl = previewRes.imageDataUrl
    }

    // 5. 合成单页打印 PDF
    patchProject(projectId, { stage: '正在合成打印 PDF...' })
    const [pageWidthMm, pageHeightMm] = getPaperSizeMm(aux.paper, aux.orientation)
    const pdfRes = await aiCreationApi.composePdf({
      pageWidthMm,
      pageHeightMm,
      imageDataUrl: coverDataUrl,
      overlayDataUrl: aux.enabled ? (printOverlayDataUrl ?? undefined) : undefined,
    })
    checkAlive()
    if (!pdfRes?.pdfBase64) {
      throw new Error('打印 PDF 合成返回为空')
    }
    const pdfBytes = base64ToUint8Array(pdfRes.pdfBase64)

    // 6. 批量生成点读语音
    patchProject(projectId, { stage: '正在生成点读语音...' })
    const ttsOrdered = new Map<string, string>()
    ttsOrdered.set('cover', project.title)
    for (const box of mappedBoxes) {
      if (typeof box.contentCode === 'number' && box.sentence.trim()) {
        // 重码时最后写入者覆盖（与规格一致）
        ttsOrdered.set(String(box.contentCode), box.sentence)
      }
    }
    const ttsItems = Array.from(ttsOrdered.entries()).map(([key, text]) => ({ key, text }))
    const ttsRes = await aiCreationApi.ttsBatch(ttsItems, project.ttsVoice, project.ttsSpeed)
    checkAlive()

    const audioUrls: Record<string, string> = {}
    const audioBase64Map: Record<string, string> = {}
    const audioBytesMap = new Map<string, Uint8Array>()

    for (const [key, dataUrl] of Object.entries(ttsRes.audioMap ?? {})) {
      if (!dataUrl) continue
      const bytes = base64ToUint8Array(dataUrl)
      audioBytesMap.set(key, bytes)
      audioBase64Map[key] = dataUrl
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const blob = new Blob([copy.buffer], { type: 'audio/mpeg' })
      audioUrls[key] = URL.createObjectURL(blob)
    }

    // 7. 组装标准点读包 ZIP
    patchProject(projectId, { stage: '正在组装点读包...' })
    const safePrefix = sanitizeBundlePrefix(project.title)
    const mapping: MappingFile = {
      topic: project.title,
      image: { width: MINDMAP_WIDTH, height: MINDMAP_HEIGHT },
      oid: {
        enabled: aux.enabled,
        dpi: Number(aux.dpi),
        dotSize: Number(aux.dotSize),
        entryCode: aux.entryCode,
        contentStartCode: aux.contentStartCode,
        paper: aux.paper,
        orientation: aux.orientation,
        assetDir: `${aux.dpi}dpi/${aux.dotSize}x${aux.dotSize}`,
        paperMm: { w: pageWidthMm, h: pageHeightMm },
      },
      tts: {
        voice: project.ttsVoice,
        speed: project.ttsSpeed,
      },
      boxes: mappedBoxes.map((b) => ({
        ...b,
        bbox: { x: b.x, y: b.y, w: b.w, h: b.h },
      })),
      branches: expansion.branches,
      patternTopic: expansion.patternTopic,
    }

    const encoder = new TextEncoder()
    const zipEntries: ZipEntryInput[] = [
      { name: `${safePrefix}-一词百练.pdf`, data: pdfBytes },
      { name: `${safePrefix}-一词百练.png`, data: coverPngBytes },
      { name: 'mapping.json', data: encoder.encode(JSON.stringify(mapping, null, 2)) },
      { name: '说明.txt', data: encoder.encode(buildReadmeTxt(mapping)) },
    ]
    const coverAudioBytes = audioBytesMap.get('cover')
    if (coverAudioBytes) {
      zipEntries.push({ name: 'cover.mp3', data: coverAudioBytes })
    }
    for (const box of mappedBoxes) {
      if (typeof box.contentCode !== 'number') continue
      const codeStr = String(box.contentCode)
      const bytes = audioBytesMap.get(codeStr)
      if (bytes) {
        zipEntries.push({ name: `1/${codeStr}.mp3`, data: bytes })
      }
    }

    const zipBlob = buildZipBlob(zipEntries)
    const zipFilename = `${safePrefix}-一词百练-${aux.dpi}dpi-${aux.dotSize}x${aux.dotSize}.zip`

    // 8. 保存项目草稿（ai-cover.png + ai-mapping.json）
    patchProject(projectId, { stage: '正在保存项目草稿...' })
    await aiCreationApi.saveProjectFile(projectId, 'ai-cover.png', coverBlob, 'image/png')
    checkAlive()
    const compactMappingJson = JSON.stringify(mapping)
    await aiCreationApi.saveProjectFile(
      projectId,
      'ai-mapping.json',
      encoder.encode(compactMappingJson),
      'application/json',
    )
    checkAlive()

    updateBundle(projectId, (prev) => {
      for (const oldUrl of Object.values(prev.audioUrls)) {
        if (oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl)
      }
      return {
        ...prev,
        runId,
        topic: project.title,
        expansion,
        coverBlob,
        coverUrl,
        boxes: mergedBoxes,
        mapping,
        overlayUrl: previewOverlayUrl,
        printOverlayDataUrl,
        pdfBytes,
        audioUrls,
        audioBase64Map,
        zipBlob,
        zipFilename,
        bundleReady: true,
        restoredFromDisk: false,
        busyAction: null,
      }
    })

    patchProject(projectId, { status: 'completed' }, ['stage', 'error'])
  } catch (err) {
    if (err instanceof Error && err.message === '__ABORTED_RUN__') {
      return
    }
    if (!isCurrentRun(projectId, runId)) return
    const message = err instanceof Error ? err.message : '制作过程发生未知错误'
    updateBundle(projectId, (prev) => ({ ...prev, busyAction: null }))
    patchProject(projectId, { status: 'failed', error: message }, ['stage'])
  }
}

export function createProject(input: {
  llmModelId?: string
  imageModelId?: string
  topic: string
  ttsVoice: AiVoiceName
  ttsSpeed: number
  aux?: Partial<AiAuxConfig>
}): AiCreationProject {
  ensureInitialized()
  const project = createProjectRecord(input)
  const runId = nextRunId(project.id)
  const nextProjects = [project, ...state.projects]
  saveProjects(nextProjects)

  setState((prev) => ({
    ...prev,
    projects: nextProjects,
    activeProjectId: project.id,
    isOpen: false,
    bundles: {
      ...prev.bundles,
      [project.id]: createEmptyBundle(project.id, runId, project.title),
    },
  }))

  void runGenerationPipeline(project.id, runId)
  return project
}

export function openProject(id: string): void {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  if (!project) return
  setState((prev) => ({
    ...prev,
    activeProjectId: id,
    isOpen: true,
  }))
  const existing = state.bundles[id]
  if (project.status === 'completed' && (!existing || !existing.coverUrl || existing.boxes.length === 0)) {
    void ensureRestored(id)
  }
}

export function closeStudio(): void {
  setState((prev) => ({ ...prev, isOpen: false }))
}

export function retryProject(id: string, opts?: { openStudio?: boolean; models?: Pick<AiCreationProject, 'llmModelId' | 'imageModelId'> }): void {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  if (!project) return

  const runId = nextRunId(id)
  revokeBundleUrls(state.bundles[id])

  const nextProjects = state.projects.map((p) => {
    if (p.id !== id) return p
    const updated: AiCreationProject = {
      ...p,
      ...opts?.models,
      status: 'processing',
      stage: '正在准备重新制作...',
      updatedAt: Date.now(),
    }
    delete updated.error
    return updated
  })
  saveProjects(nextProjects)

  setState((prev) => ({
    ...prev,
    projects: nextProjects,
    activeProjectId: id,
    isOpen: opts?.openStudio ?? false,
    bundles: {
      ...prev.bundles,
      [id]: createEmptyBundle(id, runId, project.title),
    },
  }))

  void runGenerationPipeline(id, runId)
}

export function deleteProject(id: string): void {
  ensureInitialized()
  // 递增 runId 使正在运行的旧任务自动放弃写回
  nextRunId(id)
  if (state.playingProjectId === id) {
    stopAudioInternal()
  }
  revokeBundleUrls(state.bundles[id])
  const cachedCover = state.coverUrls[id]
  if (cachedCover && cachedCover.startsWith('blob:')) {
    URL.revokeObjectURL(cachedCover)
  }

  const nextProjects = state.projects.filter((p) => p.id !== id)
  saveProjects(nextProjects)

  setState((prev) => {
    const nextBundles = { ...prev.bundles }
    delete nextBundles[id]
    const nextCovers = { ...prev.coverUrls }
    delete nextCovers[id]
    const wasActive = prev.activeProjectId === id
    return {
      ...prev,
      projects: nextProjects,
      bundles: nextBundles,
      coverUrls: nextCovers,
      activeProjectId: wasActive ? null : prev.activeProjectId,
      isOpen: wasActive ? false : prev.isOpen,
    }
  })
}

export async function ensureCoverLoaded(id: string): Promise<string | null> {
  ensureInitialized()
  if (state.coverUrls[id]) return state.coverUrls[id]
  const existing = state.bundles[id]?.coverUrl
  if (existing) {
    setState((prev) => ({ ...prev, coverUrls: { ...prev.coverUrls, [id]: existing } }))
    return existing
  }
  if (coverLoadingSet.has(id)) return null
  coverLoadingSet.add(id)
  try {
    const blob = await aiCreationApi.fetchProjectFile(id, 'ai-cover.png')
    if (!blob) return null
    const url = URL.createObjectURL(blob)
    setState((prev) => ({ ...prev, coverUrls: { ...prev.coverUrls, [id]: url } }))
    return url
  } catch {
    return null
  } finally {
    coverLoadingSet.delete(id)
  }
}

export function shouldSkipDiskRestore(bundle?: RuntimeBundle | null): boolean {
  if (!bundle || !bundle.coverUrl) return false
  if (bundle.bundleReady) return true
  return !bundle.restoredFromDisk && bundle.boxes.length > 0
}

export async function ensureRestored(id: string): Promise<RuntimeBundle | null> {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  if (!project) return null
  const currentBundle = state.bundles[id]
  if (shouldSkipDiskRestore(currentBundle)) {
    return currentBundle
  }
  const inFlight = restoringMap.get(id)
  if (inFlight) return inFlight

  const runId = runCounters.get(id) ?? nextRunId(id)
  const task = (async (): Promise<RuntimeBundle | null> => {
    updateBundle(id, (prev) => ({ ...prev, busyAction: 'restoring' }))
    try {
      const [coverBlob, mappingBlob, zipBlobFromDisk] = await Promise.all([
        aiCreationApi.fetchProjectFile(id, 'ai-cover.png').catch(() => null),
        aiCreationApi.fetchProjectFile(id, 'ai-mapping.json').catch(() => null),
        aiCreationApi.fetchProjectFile(id, 'ai-bundle.zip').catch(() => null),
      ])
      if (!isCurrentRun(id, runId)) return null

      let zipEntries: Map<string, Uint8Array> | null = null
      if (zipBlobFromDisk) {
        try {
          zipEntries = await readZipEntries(await zipBlobFromDisk.arrayBuffer())
        } catch {
          // ZIP 损坏时仍允许依靠独立 ai-mapping.json 恢复
          zipEntries = null
        }
      }

      let mapping: MappingFile | null = null
      if (mappingBlob) {
        const text = await mappingBlob.text()
        if (text.trim()) {
          mapping = parseMappingJson(text, project.title)
        }
      }
      if (!mapping && zipEntries) {
        const zipMappingBytes = zipEntries.get('mapping.json')
        if (zipMappingBytes) {
          const text = new TextDecoder('utf-8').decode(zipMappingBytes)
          mapping = parseMappingJson(text, project.title)
        }
      }

      const audioUrls: Record<string, string> = {}
      const audioBase64Map: Record<string, string> = {}
      if (zipEntries) {
        const coverMp3 = zipEntries.get('cover.mp3')
        if (coverMp3) {
          const copy = new Uint8Array(coverMp3.byteLength)
          copy.set(coverMp3)
          audioUrls.cover = URL.createObjectURL(new Blob([copy.buffer], { type: 'audio/mpeg' }))
          audioBase64Map.cover = `data:audio/mpeg;base64,${uint8ArrayToBase64(coverMp3)}`
        }
        for (const box of mapping?.boxes ?? []) {
          if (typeof box.contentCode !== 'number') continue
          const key = String(box.contentCode)
          const mp3 = zipEntries.get(`1/${key}.mp3`)
          if (mp3) {
            const copy = new Uint8Array(mp3.byteLength)
            copy.set(mp3)
            audioUrls[key] = URL.createObjectURL(new Blob([copy.buffer], { type: 'audio/mpeg' }))
            audioBase64Map[key] = `data:audio/mpeg;base64,${uint8ArrayToBase64(mp3)}`
          }
        }
      }

      const coverUrl = coverBlob ? URL.createObjectURL(coverBlob) : state.coverUrls[id] ?? null
      if (coverUrl) {
        setState((prev) => ({ ...prev, coverUrls: { ...prev.coverUrls, [id]: coverUrl } }))
      }

      const restoredExpansion: TopicExpansion | null =
        mapping?.branches && mapping.branches.length > 0
          ? { topic: mapping.topic, patternTopic: mapping.patternTopic, branches: mapping.branches }
          : null

      const nextBundle: RuntimeBundle = {
        ...(state.bundles[id] ?? createEmptyBundle(id, runId, project.title)),
        runId,
        topic: project.title,
        expansion: restoredExpansion,
        coverBlob,
        coverUrl,
        boxes: mapping?.boxes ?? [],
        mapping,
        overlayUrl: null,
        printOverlayDataUrl: null,
        pdfBytes: null,
        audioUrls,
        audioBase64Map,
        zipBlob: null,
        zipFilename:
          project.lastBundlePath ??
          `${sanitizeBundlePrefix(project.title)}-一词百练-${project.aux.dpi}dpi-${project.aux.dotSize}x${project.aux.dotSize}.zip`,
        bundleReady: false,
        restoredFromDisk: true,
        busyAction: null,
      }

      updateBundle(id, () => nextBundle)
      return nextBundle
    } catch {
      updateBundle(id, (prev) => ({ ...prev, busyAction: null }))
      return null
    } finally {
      restoringMap.delete(id)
    }
  })()

  restoringMap.set(id, task)
  return task
}

/**
 * 「换一张」：先清空内存成品（bundleReady=false, zipBlob=null, pdfBytes=null），
 * 若当前有分支且非忙碌则重生成图集与绘制 900x1600 导图，不重配音、不写草稿、不改 lastBundlePath。
 */
export async function regenerateImage(id: string, selection?: Pick<AiCreationProject, 'imageModelId'>): Promise<void> {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  const bundle = state.bundles[id]
  if (!project || !bundle) return

  // 按规格：清内存成品发生在检查分支/绘图忙之前
  updateBundle(id, (prev) => ({
    ...prev,
    bundleReady: false,
    zipBlob: null,
    pdfBytes: null,
  }))

  const expansion = bundle.expansion
  if (!expansion || !expansion.branches || expansion.branches.length === 0) return
  if (bundle.busyAction !== null) return

  if (selection) patchProject(id, { imageModelId: selection.imageModelId })
  const runId = bundle.runId
  updateBundle(id, (prev) => ({ ...prev, busyAction: 'regenerating' }))

  try {
    const labels = expansion.branches.flatMap((b) => b.items ?? [])
    if (labels.length === 0) {
      updateBundle(id, (prev) => ({ ...prev, busyAction: null }))
      return
    }
    const atlasSpec = computeAtlasSize(labels.length)
    const atlasRes = await aiCreationApi.generateAtlas({
      modelConfigId: selection ? selection.imageModelId : project.imageModelId,
      topic: project.title,
      labels,
      width: atlasSpec.width,
      height: atlasSpec.height,
      cols: atlasSpec.cols,
      rows: atlasSpec.rows,
    })
    if (!isCurrentRun(id, runId)) return

    const atlasImg = await decodeImageElement(atlasRes.imageDataUrl)
    if (!isCurrentRun(id, runId)) return

    const { pixels, width: iw, height: ih } = readImagePixels(atlasImg)
    const rects = sliceAtlasRects(pixels, iw, ih, atlasSpec.cols, atlasSpec.rows)

    const canvas = document.createElement('canvas')
    const layout = renderMindmapToCanvas(canvas, expansion, project.title, atlasImg, rects)
    const coverBlob = await canvasToPngBlob(canvas)
    if (!isCurrentRun(id, runId)) return

    const aux = clampAuxConfig(project.aux)
    const mappedBoxes = assignContentCodes(layout.boxes, aux)
    const codeById = new Map(mappedBoxes.map((b) => [b.id, b]))
    const mergedBoxes = layout.boxes.map((b) => {
      const m = codeById.get(b.id)
      return m
        ? { ...b, contentCode: m.contentCode, audio: m.audio, bbox: { x: b.x, y: b.y, w: b.w, h: b.h } }
        : { ...b, bbox: { x: b.x, y: b.y, w: b.w, h: b.h } }
    })

    const coverUrl = URL.createObjectURL(coverBlob)
    let nextOverlayUrl = state.bundles[id]?.overlayUrl ?? null
    if (aux.enabled && !bundle.restoredFromDisk) {
      try {
        const previewSpec = computeOidRegions(mappedBoxes, aux, 'preview')
        const previewRes = await aiCreationApi.renderOidOverlay({
          width: previewSpec.width,
          height: previewSpec.height,
          dpi: aux.dpi,
          dotSize: aux.dotSize,
          regions: previewSpec.regions,
        })
        if (isCurrentRun(id, runId)) {
          nextOverlayUrl = previewRes.imageDataUrl
        }
      } catch {
        // 预览码点刷新失败不影响新图展示
      }
    }

    updateBundle(id, (prev) => {
      if (prev.coverUrl && prev.coverUrl.startsWith('blob:')) URL.revokeObjectURL(prev.coverUrl)
      return {
        ...prev,
        coverBlob,
        coverUrl,
        boxes: mergedBoxes,
        overlayUrl: nextOverlayUrl,
        busyAction: null,
      }
    })
    setState((prev) => ({
      ...prev,
      coverUrls: { ...prev.coverUrls, [id]: coverUrl },
    }))
  } catch (error) {
    updateBundle(id, (prev) => ({ ...prev, busyAction: null }))
    throw error
  }
}

export async function refreshPreviewOverlay(id: string, auxInput: AiAuxConfig): Promise<void> {
  const bundle = state.bundles[id]
  if (!bundle || bundle.restoredFromDisk) return
  const aux = clampAuxConfig(auxInput)
  if (!aux.enabled || bundle.boxes.length === 0) {
    updateBundle(id, (prev) => ({ ...prev, overlayUrl: null }))
    return
  }
  const runId = bundle.runId
  try {
    const mapped = assignContentCodes(bundle.boxes, aux)
    const previewSpec = computeOidRegions(mapped, aux, 'preview')
    const res = await aiCreationApi.renderOidOverlay({
      width: previewSpec.width,
      height: previewSpec.height,
      dpi: aux.dpi,
      dotSize: aux.dotSize,
      regions: previewSpec.regions,
    })
    if (isCurrentRun(id, runId)) {
      updateBundle(id, (prev) => ({ ...prev, overlayUrl: res.imageDataUrl }))
    }
  } catch {
    // 忽略预览码点刷新异常
  }
}

/**
 * 导出点读包：检查内存 zipBlob → 保存 ai-bundle.zip 到后端 → 触发浏览器下载 → 记录 lastBundlePath。
 * 写盘失败绝不更新 lastBundlePath。
 */
export async function exportBundle(
  id: string,
): Promise<{ ok: boolean; filename?: string; error?: string }> {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  const bundle = state.bundles[id]
  if (!project || !bundle || !bundle.bundleReady || !bundle.zipBlob) {
    return { ok: false, error: '点读包尚未就绪，请重新制作后再导出' }
  }
  if (bundle.busyAction === 'exporting') {
    return { ok: false, error: '正在导出点读包，请稍候' }
  }

  updateBundle(id, (prev) => ({ ...prev, busyAction: 'exporting' }))
  try {
    await aiCreationApi.saveProjectFile(id, 'ai-bundle.zip', bundle.zipBlob, 'application/zip')

    const filename =
      bundle.zipFilename ||
      `${sanitizeBundlePrefix(project.title)}-一词百练-${project.aux.dpi}dpi-${project.aux.dotSize}x${project.aux.dotSize}.zip`

    triggerBrowserDownload(bundle.zipBlob, filename)
    patchProject(id, { lastBundlePath: filename })
    updateBundle(id, (prev) => ({ ...prev, busyAction: null }))
    return { ok: true, filename }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '导出点读包失败'
    updateBundle(id, (prev) => ({ ...prev, busyAction: null }))
    return { ok: false, error: msg }
  }
}

/** 直接下载已保存的 ai-bundle.zip。 */
export async function downloadSavedBundle(id: string): Promise<void> {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  if (!project) return
  const bundle = state.bundles[id]
  const filename =
    project.lastBundlePath ||
    bundle?.zipFilename ||
    `${sanitizeBundlePrefix(project.title)}-一词百练-${project.aux.dpi}dpi-${project.aux.dotSize}x${project.aux.dotSize}.zip`

  let blob = bundle?.zipBlob ?? null
  if (!blob) {
    blob = await aiCreationApi.fetchProjectFile(id, 'ai-bundle.zip')
  }
  if (!blob) {
    throw new Error('未找到已保存的点读包文件')
  }
  triggerBrowserDownload(blob, filename)
}

/** 下载无码原图 PNG（mindmap-<主题>.png）。 */
export async function downloadOriginalPng(id: string): Promise<void> {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  if (!project) return
  let blob = state.bundles[id]?.coverBlob ?? null
  if (!blob) {
    blob = await aiCreationApi.fetchProjectFile(id, 'ai-cover.png')
  }
  if (!blob) {
    throw new Error('原图尚未就绪')
  }
  triggerBrowserDownload(blob, `mindmap-${sanitizeBundlePrefix(project.title)}.png`)
}

/** 点击热区朗读：优先播 audioUrls[contentCode]，缺片调 ttsSingle 即时合成。 */
export async function playBoxAudio(id: string, box: MindmapBox): Promise<void> {
  ensureInitialized()
  const project = state.projects.find((p) => p.id === id)
  if (!project) return

  stopAudioInternal(null)
  const mySeq = ++audioPlaySeq

  const bundle = state.bundles[id]
  const codeKey = typeof box.contentCode === 'number' ? String(box.contentCode) : null
  let url = (codeKey && bundle?.audioUrls[codeKey]) || (box.audio && bundle?.audioUrls[box.audio]) || null
  let isTemp = false

  if (!url) {
    const sentence = box.sentence?.trim()
    if (!sentence) {
      setState((prev) => ({ ...prev, playbackMessage: '该区域暂无可朗读句子' }))
      return
    }
    setState((prev) => ({
      ...prev,
      playingBoxId: box.id,
      playingProjectId: id,
      playbackMessage: '正在合成语音...',
    }))
    try {
      const tts = await aiCreationApi.ttsSingle(sentence, project.ttsVoice, project.ttsSpeed)
      if (mySeq !== audioPlaySeq) return
      const bytes = base64ToUint8Array(tts.audioDataUrl)
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const blob = new Blob([copy.buffer], { type: 'audio/mpeg' })
      url = URL.createObjectURL(blob)
      if (codeKey && state.bundles[id]) {
        updateBundle(id, (prev) => ({
          ...prev,
          audioUrls: { ...prev.audioUrls, [codeKey]: url! },
          audioBase64Map: { ...prev.audioBase64Map, [codeKey]: tts.audioDataUrl },
        }))
      } else {
        isTemp = true
      }
    } catch (err) {
      if (mySeq !== audioPlaySeq) return
      const msg = err instanceof Error ? err.message : '即时语音合成失败'
      setState((prev) => ({
        ...prev,
        playingBoxId: null,
        playingProjectId: null,
        playbackMessage: msg,
      }))
      return
    }
  }

  if (mySeq !== audioPlaySeq || !url) return

  const audio = new Audio(url)
  currentAudio = audio
  if (isTemp) currentTempAudioUrl = url

  setState((prev) => ({
    ...prev,
    playingBoxId: box.id,
    playingProjectId: id,
    playbackMessage: '正在播放',
  }))

  const clearOnDone = () => {
    if (currentAudio === audio) {
      currentAudio = null
      if (isTemp && currentTempAudioUrl === url) {
        URL.revokeObjectURL(currentTempAudioUrl)
        currentTempAudioUrl = null
      }
      setState((prev) => ({
        ...prev,
        playingBoxId: null,
        playingProjectId: null,
        playbackMessage: '播放完成',
      }))
    }
  }

  audio.onended = clearOnDone
  audio.onerror = clearOnDone

  try {
    await audio.play()
  } catch {
    if (currentAudio === audio) {
      currentAudio = null
      if (isTemp && currentTempAudioUrl === url) {
        URL.revokeObjectURL(currentTempAudioUrl)
        currentTempAudioUrl = null
      }
      setState((prev) => ({
        ...prev,
        playingBoxId: null,
        playingProjectId: null,
        playbackMessage: '音频播放失败',
      }))
    }
  }
}

export function stopAudio(): void {
  stopAudioInternal(null)
}

function subscribe(listener: () => void): () => void {
  ensureInitialized()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): AiCreationState {
  ensureInitialized()
  return state
}

export interface AiCreationController extends AiCreationState {
  activeProject: AiCreationProject | null
  activeBundle: RuntimeBundle | null
  createProject: typeof createProject
  openProject: typeof openProject
  closeStudio: typeof closeStudio
  retryProject: typeof retryProject
  deleteProject: typeof deleteProject
  ensureCoverLoaded: typeof ensureCoverLoaded
  ensureRestored: typeof ensureRestored
  regenerateImage: typeof regenerateImage
  refreshPreviewOverlay: typeof refreshPreviewOverlay
  exportBundle: typeof exportBundle
  downloadSavedBundle: typeof downloadSavedBundle
  downloadOriginalPng: typeof downloadOriginalPng
  playBoxAudio: typeof playBoxAudio
  stopAudio: typeof stopAudio
}

/** 模块级持久化 Store 的 React Hook（跨页面/返回列表保持后台制作任务不断流）。 */
export function useAiCreationController(): AiCreationController {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const activeProject = snap.activeProjectId
    ? snap.projects.find((p) => p.id === snap.activeProjectId) ?? null
    : null
  const activeBundle = snap.activeProjectId ? snap.bundles[snap.activeProjectId] ?? null : null

  return {
    ...snap,
    activeProject,
    activeBundle,
    createProject,
    openProject,
    closeStudio,
    retryProject,
    deleteProject,
    ensureCoverLoaded,
    ensureRestored,
    regenerateImage,
    refreshPreviewOverlay,
    exportBundle,
    downloadSavedBundle,
    downloadOriginalPng,
    playBoxAudio,
    stopAudio,
  }
}
