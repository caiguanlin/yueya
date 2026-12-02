// 原书辅码编辑器的数据装载、框键与保存逻辑。
// 框键：句子 p<page>:s<sentenceIndex>（page 为 OCR 1 起始页码）、多音频 multi:<fileName>、自定义 custom:<id>。
import { projectFilesApi } from '../../api/projectFiles'
import {
  MAX_REPEAT,
  normalizeAuxCode,
  type AuxCodeSettings,
  type BookAlignment,
  type BookAudioMapping,
  type BookCustomAudio,
  type BookCustomCodes,
  type BookOcr,
  type Box,
  type CustomAudioEntry,
  type CustomRegion,
} from '../../api/editorTypes'

export const FILES = {
  ocr: 'book-ocr.json',
  reviewed: 'book-ocr-reviewed.json',
  alignment: 'book-alignment.json',
  mapping: 'book-audio-mapping.json',
  customCodes: 'book-custom-codes.json',
  customAudio: 'book-custom-audio.json',
  aux: 'aux-code.json',
} as const

export type EditorBoxKind = 'sentence' | 'multi' | 'custom'

/** 画布上一个可选中的框（OCR 像素坐标，pageIndex 1 起始）。 */
export interface EditorBox {
  key: string
  kind: EditorBoxKind
  pageIndex: number
  box: Box
  shape: 'rect' | 'ellipse'
  text: string
  sentenceIndex?: number
  /** multi/tts 绑定的音频文件 */
  audioFileName?: string
}

export interface EditorData {
  ocr: BookOcr | null
  alignment: BookAlignment
  mapping: BookAudioMapping | null
  customCodes: BookCustomCodes
  customAudio: BookCustomAudio
  aux: AuxCodeSettings
}

export const emptyAlignment = (sentenceCount = 0): BookAlignment => ({
  version: 1,
  sentenceCount,
  matchedCount: 0,
  mode: 'line',
  alignments: [],
})

export const sentenceKey = (page: number, sentenceIndex: number) => `p${page}:s${sentenceIndex}`
export const multiKey = (fileName: string) => `multi:${fileName}`
export const customKey = (id: string) => `custom:${id}`

export async function loadEditorData(id: string): Promise<EditorData> {
  const read = <T,>(n: string) => projectFilesApi.readJson<T>(id, n).catch(() => null)
  const [reviewed, raw, alignment, mapping, customCodes, customAudio, aux] = await Promise.all([
    read<BookOcr>(FILES.reviewed),
    read<BookOcr>(FILES.ocr),
    read<BookAlignment>(FILES.alignment),
    read<BookAudioMapping>(FILES.mapping),
    read<BookCustomCodes>(FILES.customCodes),
    read<BookCustomAudio>(FILES.customAudio),
    read<unknown>(FILES.aux),
  ])
  const ocr = reviewed && Array.isArray(reviewed.sentences) ? reviewed : raw
  const p0 = ocr?.pages?.[0]
  const ocrPageMm = p0?.width && p0?.height ? { w: (p0.width * 25.4) / 144, h: (p0.height * 25.4) / 144 } : null
  return {
    ocr,
    alignment: alignment && Array.isArray(alignment.alignments) ? alignment : emptyAlignment(ocr?.sentenceCount ?? 0),
    mapping: mapping && Array.isArray(mapping.entries) ? mapping : null,
    customCodes: { regions: Array.isArray(customCodes?.regions) ? customCodes.regions : [] },
    customAudio: { version: 1, entries: customAudio?.entries && typeof customAudio.entries === 'object' ? customAudio.entries : {} },
    aux: normalizeAuxCode(aux, ocrPageMm),
  }
}

/** 根据模式生成画布上的全部框，boxOverrides 覆盖几何位置。 */
export function buildBoxes(audioMode: string, d: EditorData): EditorBox[] {
  const out: EditorBox[] = []
  const ov = d.alignment.boxOverrides ?? {}
  if (audioMode === 'multi') {
    for (const e of d.mapping?.entries ?? []) {
      if (e.pageIndex == null || !e.box) continue
      const key = multiKey(e.fileName)
      out.push({ key, kind: 'multi', pageIndex: e.pageIndex, box: ov[key] ?? e.box, shape: 'rect', text: e.originalName, audioFileName: e.fileName })
    }
  } else if (d.ocr) {
    const ttsBySentence = new Map<number, string>()
    if (audioMode === 'tts') for (const e of d.mapping?.entries ?? []) if (e.sentenceIndex != null) ttsBySentence.set(e.sentenceIndex, e.fileName)
    for (const s of d.ocr.sentences) {
      if (!s.box) continue
      const key = sentenceKey(s.pageIndex, s.sentenceIndex)
      out.push({
        key,
        kind: 'sentence',
        pageIndex: s.pageIndex,
        box: ov[key] ?? s.box,
        shape: 'rect',
        text: s.text,
        sentenceIndex: s.sentenceIndex,
        audioFileName: ttsBySentence.get(s.sentenceIndex),
      })
    }
  }
  for (const r of d.customCodes.regions) {
    out.push({
      key: customKey(r.id),
      kind: 'custom',
      pageIndex: r.pageIndex,
      box: { x: r.x, y: r.y, width: r.width, height: r.height },
      shape: r.shape === 'ellipse' ? 'ellipse' : 'rect',
      text: r.label || (r.audioFileName ? `手工区域 · ${r.audioFileName.split('/').pop()}` : '手工区域'),
      audioFileName: r.audioFileName,
    })
  }
  return out
}

/** 自动区间：single 取句对齐；无匹配返回 null（start=-1 不能当 0 播放）。 */
export function autoRange(d: EditorData, b: EditorBox): { start: number; end: number } | null {
  if (b.sentenceIndex == null) return null
  const a = d.alignment.alignments.find((x) => x.sentenceIndex === b.sentenceIndex)
  if (!a || a.start < 0 || a.end <= a.start) return null
  return { start: a.start, end: a.end }
}

export function effectiveRange(d: EditorData, b: EditorBox) {
  const m = d.alignment.manualRanges?.[b.key]
  if (m) return { start: m.start, end: m.end, manual: true }
  const r = autoRange(d, b)
  return r ? { ...r, manual: false } : null
}

export const clampRepeat = (n: number) => Math.min(MAX_REPEAT, Math.max(1, Math.round(n) || 1))

/** 删除自定义区域时一并清理手动时段、排除、重复、覆盖和自定义音频。 */
export function removeKeyArtifacts(d: EditorData, key: string): EditorData {
  const al = { ...d.alignment }
  if (al.manualRanges) { const m = { ...al.manualRanges }; delete m[key]; al.manualRanges = m }
  if (al.repeatCounts) { const m = { ...al.repeatCounts }; delete m[key]; al.repeatCounts = m }
  if (al.boxOverrides) { const m = { ...al.boxOverrides }; delete m[key]; al.boxOverrides = m }
  if (al.excludedBoxKeys) al.excludedBoxKeys = al.excludedBoxKeys.filter((k) => k !== key)
  const entries = { ...d.customAudio.entries }
  delete entries[key]
  const aux = d.aux.entryBoxKey === key ? { ...d.aux, entryBoxKey: null } : d.aux
  return { ...d, alignment: al, customAudio: { version: 1, entries }, aux }
}

export function newRegion(
  pageIndex: number,
  box: Box,
  shape: 'rect' | 'ellipse',
  audioFileName?: string,
  label?: string,
): CustomRegion {
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    pageIndex,
    ...box,
    shape,
    audioFileName,
    ...(label ? { label } : {}),
    createdAt: new Date().toISOString(),
  }
}

/** 页内钳制，最小 8×6 OCR 像素。 */
export function clampBox(b: Box, pw: number, ph: number): Box {
  const width = Math.min(pw, Math.max(8, b.width))
  const height = Math.min(ph, Math.max(6, b.height))
  return {
    x: Math.round(Math.min(pw - width, Math.max(0, b.x))),
    y: Math.round(Math.min(ph - height, Math.max(0, b.y))),
    width: Math.round(width),
    height: Math.round(height),
  }
}

/** OCR 平面为 PDF scale=2，即 144 px/inch。 */
export const OCR_PX_PER_MM = 144 / 25.4

export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
export const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
/** 手柄缩放的最小边长（OCR 像素）。 */
export const MIN_RESIZE_PX = 12

/** 按手柄方向缩放：被拖的边跟随指针、对边固定，边裁剪到页内，最小 MIN_RESIZE_PX。 */
export function resizeBox(s: Box, h: Handle, dx: number, dy: number, pw: number, ph: number): Box {
  let x0 = s.x
  let y0 = s.y
  let x1 = s.x + s.width
  let y1 = s.y + s.height
  if (h.includes('w')) x0 = Math.min(x1 - MIN_RESIZE_PX, Math.max(0, x0 + dx))
  if (h.includes('e')) x1 = Math.max(x0 + MIN_RESIZE_PX, Math.min(pw, x1 + dx))
  if (h.includes('n')) y0 = Math.min(y1 - MIN_RESIZE_PX, Math.max(0, y0 + dy))
  if (h.includes('s')) y1 = Math.max(y0 + MIN_RESIZE_PX, Math.min(ph, y1 + dy))
  return clampBox({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, pw, ph)
}

// ---------------------------------------------------------------- 码值预览
// 逐行移植 yueya-worker/worker/export.py 的 plan_regions + assign_codes，保证「显示码值」与导出一致。
// 改动 worker 的赋码规则时须同步这里。

const MIN_SEGMENT = 0.005

interface Seg {
  start: number
  end: number
}

interface PlanAudio {
  sourceFile?: string
  segments: Seg[]
}

export interface CodeRegion {
  /** 导出 codes.json 里的 boxKey：p<page>:s<i>、seg:<a>-<b>、p<page>:page、multi:<file>、custom:<id> */
  boxKey: string
  pageIndex: number
  /** OCR 像素，已含点读面积外扩（整页与自定义区域不外扩）；与邻近区域相碰的一侧外扩已缩到间隙中点 */
  box: Box
  /** 外扩前的框（句框并集、覆盖后的框或自定义区域本身） */
  rawBox: Box
  audio: PlanAudio
  repeat: number
  priority: number
  custom: boolean
  /** 区域覆盖的编辑器框键：段落组为组内各句，整页为该页各句 */
  memberKeys: string[]
  audioKey?: string
  code?: number
  isEntry?: boolean
}

export interface CodePlan {
  /** 已分配码值的区域，顺序与导出相同（普通在前、自定义在后） */
  regions: CodeRegion[]
  /** 编辑器框键 → 所属区域 */
  byBoxKey: Map<string, CodeRegion>
  /** level=page 时的整页区域，键为 1 起始页码 */
  pageRegions: Map<number, CodeRegion>
  /** 没有可播音频、导出时会跳过的框键（整页区域只记 p<page>:page），仅供预览提示「无音频」 */
  noAudioKeys: Set<string>
  /** 本次新分配（或因重复而改分）的码值偏移，页面须合并进 alignment.codeOffsets 持久化，之后码值不再变 */
  newOffsets: Record<string, number>
  /** 同页区域两两相交的重叠，按页码、位置排序；非空时导出会被 worker 拒绝 */
  conflicts: CodeConflict[]
  /** 与导出相同的超限错误文案；为 null 表示全部分配成功 */
  error: string | null
}

/** 两个出码区域重叠：外扩避让后的框仍相交，且交集两边都超过 MIN_OVERLAP_PX */
export interface CodeConflict {
  pageIndex: number
  a: CodeRegion
  b: CodeRegion
  /** 交集（OCR 像素） */
  box: Box
}

/** 交集任一边不超过该值（OCR 像素，约 0.35mm）视为只是挨着，不算重叠。与 worker 的 MIN_OVERLAP_PX 一致 */
export const MIN_OVERLAP_PX = 2

/** 交集两边都超过 MIN_OVERLAP_PX 时返回交集，否则 null。 */
function intersectBox(a: Box, b: Box): Box | null {
  const x0 = Math.max(a.x, b.x)
  const y0 = Math.max(a.y, b.y)
  const x1 = Math.min(a.x + a.width, b.x + b.width)
  const y1 = Math.min(a.y + a.height, b.y + b.height)
  return x1 - x0 > MIN_OVERLAP_PX && y1 - y0 > MIN_OVERLAP_PX ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null
}

const touches = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/**
 * 点读面积外扩避让：原框彼此不重叠、只因外扩才相碰的两个同页区域，把相对的两边各缩到原框间隙的中点
 * （上下左右都分开时取间隙大的那个方向）。只做收缩且全部以原框为准，与遍历顺序无关。
 * 原框本身就相交的留给 findOverlaps 报重叠。逐行对应 worker 的 _avoid_padding_overlap。
 */
function avoidPaddingOverlap(regions: CodeRegion[]) {
  const padded = regions.map((r) => ({ ...r.box }))
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i]
      const b = regions[j]
      if (a.pageIndex !== b.pageIndex || !touches(padded[i], padded[j]) || intersectBox(a.rawBox, b.rawBox)) continue
      const ra = a.rawBox
      const rb = b.rawBox
      const gapX = Math.max(rb.x - (ra.x + ra.width), ra.x - (rb.x + rb.width))
      const gapY = Math.max(rb.y - (ra.y + ra.height), ra.y - (rb.y + rb.height))
      if (gapX >= gapY) {
        // a 在左：a 的右边与 b 的左边相对；否则反之
        const aLeft = rb.x - (ra.x + ra.width) >= ra.x - (rb.x + rb.width)
        const [l, r] = aLeft ? [a, b] : [b, a]
        const mid = (l.rawBox.x + l.rawBox.width + r.rawBox.x) / 2
        const lRight = Math.min(l.box.x + l.box.width, mid)
        l.box = { ...l.box, width: lRight - l.box.x }
        const rLeft = Math.max(r.box.x, mid)
        r.box = { ...r.box, x: rLeft, width: r.box.x + r.box.width - rLeft }
      } else {
        const aTop = rb.y - (ra.y + ra.height) >= ra.y - (rb.y + rb.height)
        const [t, u] = aTop ? [a, b] : [b, a]
        const mid = (t.rawBox.y + t.rawBox.height + u.rawBox.y) / 2
        const tBottom = Math.min(t.box.y + t.box.height, mid)
        t.box = { ...t.box, height: tBottom - t.box.y }
        const uTop = Math.max(u.box.y, mid)
        u.box = { ...u.box, y: uTop, height: u.box.y + u.box.height - uTop }
      }
    }
  }
}

/** 同页区域两两求交，返回全部重叠，按页码、交集位置排序。 */
export function findOverlaps(regions: CodeRegion[]): CodeConflict[] {
  const out: CodeConflict[] = []
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i]
      const b = regions[j]
      if (a.pageIndex !== b.pageIndex) continue
      const box = intersectBox(a.box, b.box)
      if (box) out.push({ pageIndex: a.pageIndex, a, b, box })
    }
  }
  return out.sort((p, q) => p.pageIndex - q.pageIndex || p.box.y - q.box.y || p.box.x - q.box.x)
}

const codeLabel = (r: CodeRegion) => (r.isEntry ? `入口码 ${r.code}` : String(r.code))

/** 重叠提示文案，与 worker 导出报错一致；最多列 max 处。 */
export function describeOverlaps(conflicts: CodeConflict[], max = 5): string {
  const items = conflicts.slice(0, max).map((c) => `第 ${c.pageIndex} 页 ${codeLabel(c.a)} 与 ${codeLabel(c.b)}`)
  const more = conflicts.length > max ? ` 等 ${conflicts.length} 处` : ''
  return `铺码区域重叠：${items.join('、')}${more}，请调整或删掉其中一个框`
}

/** 读取已持久化的码值偏移，只接受非负整数。 */
export function readCodeOffsets(raw: unknown): Map<string, number> {
  const m = new Map<string, number>()
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0) m.set(k, v)
    }
  }
  return m
}

/** 清空已分配的码值偏移，下次规划时全部区域从内容起始码按顺序重新编码。 */
export function clearCodeOffsets(al: BookAlignment): BookAlignment {
  const next = { ...al }
  delete next.codeOffsets
  return next
}

/** 区域键覆盖的句子区间：seg:<a>-<b> → [a,b]，p<page>:s<i> → [i,i]；整页、多音频、自定义区域没有。 */
function keySentenceRange(key: string): [number, number] | null {
  let m = /^seg:(\d+)-(\d+)$/.exec(key)
  if (m) return [Number(m[1]), Number(m[2])]
  m = /^p\d+:s(\d+)$/.exec(key)
  if (m) return [Number(m[1]), Number(m[1])]
  return null
}

function cleanSegments(segs: { start?: unknown; end?: unknown }[]): Seg[] {
  const out: Seg[] = []
  for (const s of segs) {
    if (s.start == null) continue
    const a = Number(s.start)
    const b = Number(s.end)
    if (!(a >= 0) || !(b - a > MIN_SEGMENT)) continue
    out.push({ start: a, end: b })
  }
  return out.sort((x, y) => x.start - y.start)
}

/** Python f"{x:.3f}"；仅在恰好落在 .0005 的二进制精确值上与 toFixed 的进位方向可能不同。 */
const fmt3 = (v: number) => v.toFixed(3)

const rangesKey = (segs: Seg[]) => 'ranges:' + segs.map((s) => `${fmt3(s.start)}-${fmt3(s.end)}`).join(';')

function audioKey(audio: PlanAudio, repeat: number): string | null {
  let key: string
  // 同一文件的不同裁剪是不同音频，须分到不同码值
  if (audio.sourceFile) key = `file:${audio.sourceFile}` + (audio.segments.length ? `@${rangesKey(audio.segments)}` : '')
  else if (audio.segments.length) key = rangesKey(audio.segments)
  else return null
  return key + (repeat > 1 ? `|x${repeat}` : '')
}

/** 自定义音源的可选裁剪 start/end（秒，相对该文件）；缺省或无效时整段播放。 */
export function customCrop(e: { start?: unknown; end?: unknown } | undefined): Seg[] {
  if (!e || typeof e.start !== 'number' || typeof e.end !== 'number') return []
  return cleanSegments([{ start: e.start, end: e.end }])
}

/** 按 boxPadding 四周外扩，但每条边最多扩到原页边界 [0, pw] × [0, ph]，与 worker 的 _pad_in_page 一致。 */
function padBoxInPage(b: Box, pad: number, pageSize?: { width?: number; height?: number }): Box {
  if (pad <= 0) return { ...b }
  const x0 = b.x
  const y0 = b.y
  const x1 = x0 + b.width
  const y1 = y0 + b.height
  const nx0 = x0 >= 0 ? Math.max(0, x0 - pad) : x0 - pad
  const ny0 = y0 >= 0 ? Math.max(0, y0 - pad) : y0 - pad
  let nx1 = x1 + pad
  let ny1 = y1 + pad
  const pw = pageSize?.width ?? 0
  const ph = pageSize?.height ?? 0
  if (pw > 0 && x1 <= pw) nx1 = Math.min(pw, nx1)
  if (ph > 0 && y1 <= ph) ny1 = Math.min(ph, ny1)
  return { x: nx0, y: ny0, width: nx1 - nx0, height: ny1 - ny0 }
}

function unionBox(bs: Box[]): Box {
  const x0 = Math.min(...bs.map((b) => b.x))
  const y0 = Math.min(...bs.map((b) => b.y))
  const x1 = Math.max(...bs.map((b) => b.x + b.width))
  const y1 = Math.max(...bs.map((b) => b.y + b.height))
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

type PlanSentence = { pageIndex: number; sentenceIndex: number; box?: Box }

/**
 * 同页相邻句合并为段落，遇分栏断开。同一行（顶边差 < 半行高）须水平间距 < 1 行高；
 * 上下相邻须水平方向有重叠，垂直间距 off 不合并、normal < 0.8 行高、loose < 1.6 行高。solo 为真的句子单独成段。
 */
function paragraphs<T extends PlanSentence>(sentences: T[], merge: string, solo: (s: T) => boolean = () => false): T[][] {
  const factor = ({ off: -1e9, normal: 0.8, loose: 1.6 } as Record<string, number>)[merge] ?? 0.8
  const groups: T[][] = []
  for (const s of sentences) {
    if (groups.length && !solo(s)) {
      const g = groups[groups.length - 1]
      const last = g[g.length - 1]
      if (!solo(last) && last.pageIndex === s.pageIndex && last.box && s.box) {
        const lb = last.box
        const sb = s.box
        const lineH = Math.min(lb.height, sb.height) || 1
        const gap = sb.y - (lb.y + lb.height)
        const hGap = Math.max(sb.x - (lb.x + lb.width), lb.x - (sb.x + sb.width))
        const sameLine = Math.abs(sb.y - lb.y) < lineH * 0.5 && hGap < lineH
        const stacked = factor > 0 && gap < lineH * factor && hGap < 0
        if (sameLine || stacked) {
          g.push(s)
          continue
        }
      }
    }
    groups.push([s])
  }
  return groups
}

export function planCodes(audioMode: string, d: EditorData): CodePlan {
  const aux = d.aux
  const mode = audioMode || 'single'
  const al = d.alignment
  const manual = al.manualRanges ?? {}
  const excluded = new Set(al.excludedBoxKeys ?? [])
  const repeats = al.repeatCounts ?? {}
  const overrides = al.boxOverrides ?? {}
  const customEntries = d.customAudio.entries ?? {}
  const pad = Number(aux.boxPadding) || 0
  const pageSizes = new Map((d.ocr?.pages ?? []).map((p) => [p.index, p]))
  const regions: CodeRegion[] = []
  const noAudio = new Set<string>()

  const add = (
    key: string,
    page: number,
    box: Box | null | undefined,
    audio: PlanAudio | null,
    members: string[],
    priority = 1,
    custom = false,
    applyPad?: boolean,
  ) => {
    if (excluded.has(key) || !box || !page) return false
    box = overrides[key] || box
    if (customEntries[key]?.fileName) audio = { sourceFile: customEntries[key].fileName, segments: customCrop(customEntries[key]) }
    else if (key in manual) {
      const m = manual[key]
      audio = { segments: cleanSegments([{ start: m.start ?? -1, end: m.end ?? -1 }]) }
    }
    if (!audio || !(audio.sourceFile || audio.segments.length)) {
      // 仅供预览：整页区域只记页键，由页面角标统一提示，不在页内各句上重复标
      for (const k of key.endsWith(':page') ? [key] : members) noAudio.add(k)
      return false
    }
    const rep = Math.max(1, Math.min(9, Math.trunc(Number(repeats[key] ?? 1) || 1)))
    const shouldPad = applyPad ?? !custom
    const padded = shouldPad ? padBoxInPage(box, pad, pageSizes.get(page)) : { ...box }
    regions.push({ boxKey: key, pageIndex: page, box: padded, rawBox: box, audio, repeat: rep, priority, custom, memberKeys: members })
    return true
  }

  const sentences = d.ocr?.sentences ?? []
  // 编辑器的删框、改框、改音频都按句记 p<page>:s<i>，段落/整页区域键对不上：分组前剔除删掉的句子、
  // 换上改过的框；单独设过音频或设为入口的句子单独成段。否则这些编辑在导出时不生效
  const kept = sentences
    .filter((s) => !excluded.has(sentenceKey(s.pageIndex, s.sentenceIndex)))
    .map((s) => {
      const ov = overrides[sentenceKey(s.pageIndex, s.sentenceIndex)]
      return ov ? { ...s, box: ov } : s
    })
  const solo = (s: PlanSentence) => {
    const k = sentenceKey(s.pageIndex, s.sentenceIndex)
    return k in manual || !!customEntries[k]?.fileName || Math.trunc(Number(repeats[k] ?? 1) || 1) > 1 || aux.entryBoxKey === k
  }
  const times = new Map(al.alignments.map((a) => [a.sentenceIndex, a]))
  const segOf = (s: PlanSentence) => {
    const a = times.get(s.sentenceIndex)
    return a ? cleanSegments([a]) : []
  }

  if (mode === 'single') {
    if (aux.level === 'sentence') {
      for (const s of sentences) {
        const key = sentenceKey(s.pageIndex, s.sentenceIndex)
        add(key, s.pageIndex, s.box, { segments: segOf(s) }, [key])
      }
    } else if (aux.level === 'paragraph') {
      for (const g of paragraphs(kept.filter((s) => s.box), aux.lineMerge, solo)) {
        const segs = cleanSegments(g.flatMap(segOf))
        const members = g.map((s) => sentenceKey(s.pageIndex, s.sentenceIndex))
        const key = g.length === 1 ? members[0] : `seg:${g[0].sentenceIndex}-${g[g.length - 1].sentenceIndex}`
        add(key, g[0].pageIndex, unionBox(g.map((s) => s.box!)), { segments: segs }, members)
      }
    } else {
      for (const p of d.ocr?.pages ?? []) {
        const ps = kept.filter((s) => s.pageIndex === p.index)
        const segs = cleanSegments(ps.flatMap(segOf))
        const box = { x: 0, y: 0, width: p.width || 0, height: p.height || 0 }
        const members = ps.filter((s) => s.box).map((s) => sentenceKey(s.pageIndex, s.sentenceIndex))
        add(`p${p.index}:page`, p.index, box, { segments: segs }, members, 1, false, false)
      }
    }
  } else {
    for (const e of d.mapping?.entries ?? []) {
      const page = e.pageIndex
      if (!page) continue
      let box: Box | null = e.box
      const pg = pageSizes.get(page)
      if (!box && pg) box = { x: 0, y: 0, width: pg.width || 0, height: pg.height || 0 }
      const key = mode === 'tts' && e.sentenceIndex != null ? sentenceKey(page, e.sentenceIndex) : multiKey(e.fileName)
      // multi 模式的框是手工放置/拉大的区域（或整页），不额外外扩；tts 仍是 OCR 句框，按 boxPadding 外扩
      add(key, page, box, { sourceFile: e.fileName, segments: [] }, [key], 1, false, mode === 'tts')
    }
  }

  for (const r of d.customCodes.regions) {
    const page = r.pageIndex || (r as CustomRegion & { page?: number }).page
    if (r.id == null || !page) continue
    const box = { x: Number(r.x) || 0, y: Number(r.y) || 0, width: Number(r.width) || 0, height: Number(r.height) || 0 }
    const key = customKey(r.id)
    add(key, Math.trunc(page), box, r.audioFileName ? { sourceFile: r.audioFileName, segments: [] } : null, [key], 1, true)
  }
  avoidPaddingOverlap(regions)

  // assign_codes：每个区域独占一个内容码（不按音频去重），普通区域先、自定义区域后；entryBoxKey 区域用入口码。
  // 已持久化的偏移（alignment.codeOffsets）原样沿用；没有偏移的区域先找覆盖过同一句的失效旧键继承其偏移
  // （段落删掉一句、拆并后仍用原码），再不然从最大偏移之后续编。删框不回收码值、也不重排其他框。
  const offsets = readCodeOffsets(al.codeOffsets)
  let next = 0
  for (const v of offsets.values()) next = Math.max(next, v + 1)
  const ordered = [...regions.filter((r) => !r.custom), ...regions.filter((r) => r.custom)]
  const current = new Set(ordered.map((r) => r.boxKey))
  const stale = [...offsets].filter(([k]) => !current.has(k)).map(([k, v]) => ({ range: keySentenceRange(k), off: v }))
  // 当前区域已持久化的偏移，继承旧键时须避开，免得新区域抢走别人的码
  const reserved = new Set<number>()
  for (const r of ordered) {
    const o = offsets.get(r.boxKey)
    if (o != null) reserved.add(o)
  }
  const taken = new Set<number>()
  const newOffsets: Record<string, number> = {}
  const limit = aux.dpi === '600' ? 26000 : 25310
  let error: string | null = null
  for (const r of ordered) {
    if (aux.entryBoxKey && r.boxKey === aux.entryBoxKey) {
      r.code = aux.entryCode
      r.isEntry = true
      continue
    }
    const k = audioKey(r.audio, r.repeat)
    if (k == null) continue
    r.audioKey = k
    let off = offsets.get(r.boxKey)
    if (off != null && taken.has(off)) off = undefined // 持久化数据里偏移重复，后者改分
    if (off == null) {
      const range = keySentenceRange(r.boxKey)
      if (range) {
        for (const s of stale) {
          if (!s.range || s.range[0] > range[1] || range[0] > s.range[1] || reserved.has(s.off) || taken.has(s.off)) continue
          if (off == null || s.off < off) off = s.off
        }
      }
    }
    if (off == null) off = next++
    taken.add(off)
    if (offsets.get(r.boxKey) !== off) newOffsets[r.boxKey] = off
    const code = aux.contentStartCode + off
    if (code > limit) {
      error = `内容码超出上限 ${limit}（${aux.dpi} dpi），请减少区域后点「重新编码」`
      continue
    }
    r.code = code
  }
  const assigned = ordered.filter((r) => r.code != null)
  const byBoxKey = new Map<string, CodeRegion>()
  const pageRegions = new Map<number, CodeRegion>()
  for (const r of assigned) {
    for (const k of r.memberKeys) if (!byBoxKey.has(k)) byBoxKey.set(k, r)
    if (r.boxKey.endsWith(':page')) pageRegions.set(r.pageIndex, r)
  }
  return { regions: assigned, byBoxKey, pageRegions, noAudioKeys: noAudio, newOffsets, conflicts: findOverlaps(assigned), error }
}

// ---------------------------------------------------------------- 复制粘贴铺码框

export interface BoxClipboard {
  sourcePageIndex: number
  box: Box
  shape: 'rect' | 'ellipse'
  label: string
  sharedRange: { start: number; end: number; text: string } | null
  customAudio: CustomAudioEntry | null
  audioFileName?: string
  repeatCount?: number
}

/** 将选中铺码框快照到编辑器内部剪贴板。 */
export function copyBoxToClipboard(mode: string, d: EditorData, b: EditorBox): BoxClipboard {
  const entry = d.customAudio.entries[b.key]
  const customAudio: CustomAudioEntry | null = entry ? { ...entry } : null
  let sharedRange: BoxClipboard['sharedRange'] = null
  if (mode === 'single' && !customAudio) {
    const r = effectiveRange(d, b)
    if (r) sharedRange = { start: r.start, end: r.end, text: d.alignment.manualRanges?.[b.key]?.text ?? b.text }
  }
  const rawRepeat = d.alignment.repeatCounts?.[b.key] ?? 1
  return {
    sourcePageIndex: b.pageIndex,
    box: { ...b.box },
    shape: b.shape,
    label: b.text,
    sharedRange,
    customAudio,
    audioFileName: mode !== 'single' ? b.audioFileName : undefined,
    ...(rawRepeat > 1 ? { repeatCount: clampRepeat(rawRepeat) } : {}),
  }
}

/** 计算粘贴目标框位置：指定锚点居中、跨页优先原位、或自动避开同页已有框。 */
export function computePasteBox(
  baseBox: Box,
  pageSize: { width: number; height: number },
  existingBoxes: Box[],
  options: { pad?: number; samePage: boolean; anchor?: { x: number; y: number } },
): Box {
  const pw = pageSize.width
  const ph = pageSize.height
  if (options.anchor) {
    return clampBox(
      {
        x: options.anchor.x - baseBox.width / 2,
        y: options.anchor.y - baseBox.height / 2,
        width: baseBox.width,
        height: baseBox.height,
      },
      pw,
      ph,
    )
  }

  const gap = Math.max(16, (options.pad ?? 0) * 2 + 8)
  const overlapsAny = (cand: Box) => existingBoxes.some((eb) => intersectBox(cand, eb) !== null)
  const clampedBase = clampBox(baseBox, pw, ph)
  if (!options.samePage && !overlapsAny(clampedBase)) return clampedBase

  const w = clampedBase.width
  const h = clampedBase.height
  const candidates: Box[] = [
    { x: clampedBase.x, y: Math.round(baseBox.y + baseBox.height + gap), width: w, height: h },
    { x: clampedBase.x, y: Math.round(baseBox.y - baseBox.height - gap), width: w, height: h },
    { x: Math.round(baseBox.x + baseBox.width + gap), y: clampedBase.y, width: w, height: h },
    { x: Math.round(baseBox.x - baseBox.width - gap), y: clampedBase.y, width: w, height: h },
  ]
  for (const cand of candidates) {
    if (cand.x < 0 || cand.y < 0 || cand.x + cand.width > pw || cand.y + cand.height > ph) continue
    if (!overlapsAny(cand)) return cand
  }

  const fallback = clampBox({ ...baseBox, x: baseBox.x + 24, y: baseBox.y + 24 }, pw, ph)
  if (fallback.x === Math.round(baseBox.x) && fallback.y === Math.round(baseBox.y)) {
    return clampBox({ ...baseBox, x: baseBox.x - 24, y: baseBox.y - 24 }, pw, ph)
  }
  return fallback
}

/** 根据剪贴板快照在目标页生成新自定义区域，并写入音频区间、自定义音源与复读次数。 */
export function pasteBoxFromClipboard(
  mode: string,
  d: EditorData,
  clip: BoxClipboard,
  pageIndex: number,
  targetBox: Box,
): { data: EditorData; newKey: string } {
  const r = newRegion(pageIndex, targetBox, clip.shape, clip.audioFileName, clip.label)
  const newKey = customKey(r.id)
  const now = new Date().toISOString()

  let alignment = d.alignment
  if (mode === 'single' && !clip.customAudio && clip.sharedRange) {
    alignment = {
      ...alignment,
      manualRanges: {
        ...(alignment.manualRanges ?? {}),
        [newKey]: {
          start: clip.sharedRange.start,
          end: clip.sharedRange.end,
          sentenceIndexes: [],
          text: clip.sharedRange.text,
          updatedAt: now,
        },
      },
    }
  }
  if (clip.repeatCount && clip.repeatCount > 1) {
    alignment = {
      ...alignment,
      repeatCounts: {
        ...(alignment.repeatCounts ?? {}),
        [newKey]: clampRepeat(clip.repeatCount),
      },
    }
  }

  const customAudio: BookCustomAudio = clip.customAudio
    ? {
        ...d.customAudio,
        entries: {
          ...d.customAudio.entries,
          [newKey]: { ...clip.customAudio, updatedAt: now },
        },
      }
    : d.customAudio

  return {
    data: {
      ...d,
      alignment,
      customCodes: {
        ...d.customCodes,
        regions: [...d.customCodes.regions, r],
      },
      customAudio,
    },
    newKey,
  }
}

export async function saveAll(id: string, d: EditorData, audioMode: string) {
  const tasks: Promise<unknown>[] = [
    projectFilesApi.writeJson(id, FILES.alignment, d.alignment),
    projectFilesApi.writeJson(id, FILES.customCodes, d.customCodes),
    projectFilesApi.writeJson(id, FILES.customAudio, d.customAudio),
    projectFilesApi.writeJson(id, FILES.aux, d.aux),
  ]
  if (audioMode !== 'single' && d.mapping) tasks.push(projectFilesApi.writeJson(id, FILES.mapping, d.mapping))
  await Promise.all(tasks)
}
