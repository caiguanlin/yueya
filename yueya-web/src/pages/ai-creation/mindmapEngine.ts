import {
  DEFAULT_AI_AUX,
  type AiAuxConfig,
  type MappingFile,
  type MindmapBox,
  type OidRegion,
  type TopicExpansion,
} from './types'

export const MINDMAP_WIDTH = 900
export const MINDMAP_HEIGHT = 1600

export const PAPER_SIZES_MM: Record<AiAuxConfig['paper'], [number, number]> = {
  A4: [210, 297],
  A5: [148, 210],
  B5: [176, 250],
}

export interface AtlasSizeSpec {
  cols: number
  rows: number
  width: number
  height: number
  ratio: number
}

export interface SourceRect {
  x: number
  y: number
  w: number
  h: number
}

export interface MindmapItemLayout {
  boxId: number
  label: string
  cx: number
  cy: number
  rx: number
  ry: number
  atlasIndex: number
}

export interface MindmapBranchLayout {
  index: number
  title: string
  prefix: string
  rowH: number
  rowY: number
  blankText: string
  blankY: number
  items: MindmapItemLayout[]
}

export interface MindmapLayoutResult {
  center: {
    cx: number
    cy: number
    r: number
    label: string
    box: MindmapBox
  }
  branchLayouts: MindmapBranchLayout[]
  boxes: MindmapBox[]
  totalLabels: number
}

export interface OidRegionsResult {
  width: number
  height: number
  scale: number
  offX: number
  offY: number
  paperMm: [number, number]
  assetDir: string
  regions: OidRegion[]
}

export interface AuxLimits {
  allowedDotSizes: readonly ('1' | '2' | '3')[]
  entryMin: number
  entryMax: number
  contentMin: number
  contentMax: number
}

export function getPaperSizeMm(
  paper: AiAuxConfig['paper'],
  orientation: AiAuxConfig['orientation'],
): [number, number] {
  const base = PAPER_SIZES_MM[paper] ?? PAPER_SIZES_MM.A4
  return orientation === 'landscape' ? [base[1], base[0]] : [base[0], base[1]]
}

export function getAuxLimits(aux: Pick<AiAuxConfig, 'dpi' | 'dotSize'>): AuxLimits {
  const dpi = aux.dpi === '1200' ? '1200' : '600'
  const allowedDotSizes: readonly AiAuxConfig['dotSize'][] =
    dpi === '600' ? (['1', '2', '3'] as const) : (['2', '3'] as const)
  const dotSize = allowedDotSizes.includes(aux.dotSize) ? aux.dotSize : '2'
  return {
    allowedDotSizes,
    entryMin: 56001,
    entryMax: dotSize === '3' ? 56310 : 56494,
    contentMin: 25001,
    contentMax: dpi === '600' ? 26000 : 25310,
  }
}

/** 严格按规格钳制铺码配置（DPI / dotSize 兼容性、入口码与内容起始码区间）。 */
export function clampAuxConfig(aux?: Partial<AiAuxConfig> | null): AiAuxConfig {
  const raw = aux ?? {}
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_AI_AUX.enabled
  const dpi: AiAuxConfig['dpi'] = raw.dpi === '1200' ? '1200' : '600'
  const allowedDots: readonly AiAuxConfig['dotSize'][] = dpi === '600' ? ['1', '2', '3'] : ['2', '3']
  const dotSize: AiAuxConfig['dotSize'] =
    raw.dotSize && allowedDots.includes(raw.dotSize) ? raw.dotSize : '2'

  const entryMin = 56001
  const entryMax = dotSize === '3' ? 56310 : 56494
  const contentMin = 25001
  const contentMax = dpi === '600' ? 26000 : 25310

  const parseNum = (v: unknown, min: number, max: number, fallback: number): number => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }

  const paper: AiAuxConfig['paper'] =
    raw.paper === 'A5' || raw.paper === 'B5' || raw.paper === 'A4' ? raw.paper : DEFAULT_AI_AUX.paper
  const orientation: AiAuxConfig['orientation'] =
    raw.orientation === 'landscape' ? 'landscape' : 'portrait'

  return {
    enabled,
    dpi,
    dotSize,
    entryCode: parseNum(raw.entryCode, entryMin, entryMax, entryMin),
    contentStartCode: parseNum(raw.contentStartCode, contentMin, contentMax, contentMin),
    paper,
    orientation,
  }
}

/** 计算 4 列插画图集的偶数宽高（28 词 -> 586x1024；8 词 -> 1024x512）。 */
export function computeAtlasSize(labelCount: number): AtlasSizeSpec {
  const cols = 4
  const rows = Math.max(1, Math.ceil(Math.max(1, labelCount) / cols))
  const ratio = cols / rows
  let width: number
  let height: number
  if (ratio >= 1) {
    width = 1024
    height = 2 * Math.round(1024 / ratio / 2)
  } else {
    height = 1024
    width = Math.max(96, 2 * Math.round((1024 * ratio) / 2))
  }
  return { cols, rows, width, height, ratio }
}

function buildUniformFallbackRects(iw: number, ih: number, cols: number, rows: number): SourceRect[] {
  const cw = iw / cols
  const ch = ih / rows
  const padX = cw * 0.09
  const padY = ch * 0.09
  const rects: SourceRect[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      rects.push({
        x: c * cw + padX,
        y: r * ch + padY,
        w: cw - 2 * padX,
        h: ch - 2 * padY,
      })
    }
  }
  return rects
}

/**
 * 复刻原版 Yct：700px 采样、四角背景平均 RGB、阈值 66 前景直方图、
 * 谷值 + 偏离惩罚选切线，异常退回均分缩 9%，正常缩 5%。
 */
export function sliceAtlasRects(
  pixels: Uint8ClampedArray | null | undefined,
  iw: number,
  ih: number,
  cols: number,
  rows: number,
): SourceRect[] {
  if (iw <= 0 || ih <= 0 || cols <= 0 || rows <= 0) {
    return []
  }
  if (!pixels || pixels.length < iw * ih * 4) {
    return buildUniformFallbackRects(iw, ih, cols, rows)
  }

  try {
    const q = Math.min(1, 700 / Math.max(iw, ih))
    const sw = Math.max(8, Math.round(iw * q))
    const sh = Math.max(8, Math.round(ih * q))

    // 采样 RGBA 到 sw x sh（q===1 时 1:1 映射）
    const sampled = new Uint8ClampedArray(sw * sh * 4)
    if (sw === iw && sh === ih) {
      sampled.set(pixels.subarray(0, sw * sh * 4))
    } else {
      for (let sy = 0; sy < sh; sy++) {
        const oy = Math.min(ih - 1, Math.floor(((sy + 0.5) * ih) / sh))
        for (let sx = 0; sx < sw; sx++) {
          const ox = Math.min(iw - 1, Math.floor(((sx + 0.5) * iw) / sw))
          const srcIdx = (oy * iw + ox) * 4
          const dstIdx = (sy * sw + sx) * 4
          sampled[dstIdx] = pixels[srcIdx]
          sampled[dstIdx + 1] = pixels[srcIdx + 1]
          sampled[dstIdx + 2] = pixels[srcIdx + 2]
          sampled[dstIdx + 3] = pixels[srcIdx + 3]
        }
      }
    }

    // 四角背景块平均 RGB
    const corner = Math.max(2, Math.floor(Math.min(sw, sh) * 0.05))
    let sumR = 0
    let sumG = 0
    let sumB = 0
    let bgCount = 0
    const sampleCorner = (x0: number, y0: number) => {
      for (let y = y0; y < y0 + corner; y++) {
        for (let x = x0; x < x0 + corner; x++) {
          const idx = (y * sw + x) * 4
          sumR += sampled[idx]
          sumG += sampled[idx + 1]
          sumB += sampled[idx + 2]
          bgCount++
        }
      }
    }
    sampleCorner(0, 0)
    sampleCorner(sw - corner, 0)
    sampleCorner(0, sh - corner)
    sampleCorner(sw - corner, sh - corner)

    const bgR = sumR / bgCount
    const bgG = sumG / bgCount
    const bgB = sumB / bgCount

    // 前景直方图（RGB 绝对差之和 > 66）
    const colHist = new Float64Array(sw)
    const rowHist = new Float64Array(sh)
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const idx = (y * sw + x) * 4
        const diff =
          Math.abs(sampled[idx] - bgR) +
          Math.abs(sampled[idx + 1] - bgG) +
          Math.abs(sampled[idx + 2] - bgB)
        if (diff > 66) {
          colHist[x]++
          rowHist[y]++
        }
      }
    }

    let maxHist = 0
    for (let x = 0; x < sw; x++) {
      if (colHist[x] > maxHist) maxHist = colHist[x]
    }
    for (let y = 0; y < sh; y++) {
      if (rowHist[y] > maxHist) maxHist = rowHist[y]
    }
    if (maxHist < 3) {
      return buildUniformFallbackRects(iw, ih, cols, rows)
    }

    const findCuts = (hist: Float64Array, length: number, count: number, origLen: number): number[] | null => {
      const cell = length / count
      const cuts: number[] = [0]
      for (let i = 1; i < count; i++) {
        const center = i * cell
        const lo = Math.max(1, Math.min(length - 2, Math.round(center - 0.4 * cell)))
        const hi = Math.max(1, Math.min(length - 2, Math.round(center + 0.4 * cell)))
        let bestR = lo
        let bestScore = Infinity
        for (let r = lo; r <= hi; r++) {
          const score =
            hist[r - 1] + hist[r] + hist[r + 1] + Math.abs(r - center) * maxHist * 0.015
          if (score < bestScore) {
            bestScore = score
            bestR = r
          }
        }
        cuts.push(Math.max(0, Math.min(origLen, bestR / q)))
      }
      cuts.push(origLen)

      const minSpan = (origLen / count) * 0.45
      for (let i = 0; i < count; i++) {
        if (cuts[i + 1] - cuts[i] < minSpan) {
          return null
        }
      }
      return cuts
    }

    const xCuts = findCuts(colHist, sw, cols, iw)
    const yCuts = findCuts(rowHist, sh, rows, ih)
    if (!xCuts || !yCuts) {
      return buildUniformFallbackRects(iw, ih, cols, rows)
    }

    const rects: SourceRect[] = []
    for (let r = 0; r < rows; r++) {
      const y0 = yCuts[r]
      const h = yCuts[r + 1] - y0
      const padY = h * 0.05
      for (let c = 0; c < cols; c++) {
        const x0 = xCuts[c]
        const w = xCuts[c + 1] - x0
        const padX = w * 0.05
        rects.push({
          x: x0 + padX,
          y: y0 + padY,
          w: w - 2 * padX,
          h: h - 2 * padY,
        })
      }
    }
    return rects
  } catch {
    return buildUniformFallbackRects(iw, ih, cols, rows)
  }
}

export function resolvePatternTopic(topic: string, patternTopic?: string): string {
  const pt = (patternTopic ?? '').trim()
  return pt || topic.trim()
}

/** 中心句：patternTopic 非空且忽略大小写不同于 topic 时用 `I can <pt>.`，否则 `This is a <topic>.`。 */
export function buildCenterSentence(topic: string, patternTopic?: string): string {
  const t = topic.trim()
  const pt = (patternTopic ?? '').trim()
  if (!t && !pt) return ''
  if (pt && pt.toLowerCase() !== t.toLowerCase()) {
    return `I can ${pt}.`
  }
  return `This is a ${t}.`
}

/** 分支句（复刻 lle）：必须同时含精确大小写的 `{topic}` 与 `{word}`，规整英文空格与标点前空白。 */
export function buildBranchSentence(
  pattern: string | undefined,
  topic: string,
  word: string,
  patternTopic?: string,
): string {
  if (!pattern) return ''
  const p = pattern.trim()
  if (!p.includes('{topic}') || !p.includes('{word}')) return ''
  const topicVal = resolvePatternTopic(topic, patternTopic)
  const wordVal = word.trim()
  if (!topicVal || !wordVal) return ''
  const replaced = p.replaceAll('{topic}', topicVal).replaceAll('{word}', wordVal)
  return replaced
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .trim()
}

/** 纸面填空行（复刻 sxe）：保留模板内部空格与标点，将 `{word}` 替换为 `_____`。 */
export function buildBlankPattern(
  pattern: string | undefined,
  topic: string,
  patternTopic?: string,
): string {
  if (!pattern) return ''
  const p = pattern.trim()
  if (!p.includes('{topic}') || !p.includes('{word}')) return ''
  const topicVal = resolvePatternTopic(topic, patternTopic)
  if (!topicVal) return ''
  return p.replaceAll('{topic}', topicVal).replaceAll('{word}', '_____')
}

const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨']

/**
 * 纯数学计算 900x1600 导图布局与全部码区坐标（不依赖 DOM Canvas）。
 * 严格遵循规格公式，坐标末步逐分量 Math.round。
 */
export function computeMindmapLayout(expansion: TopicExpansion, topic: string): MindmapLayoutResult {
  const topicTrimmed = topic.trim()
  const patternTopic = expansion.patternTopic?.trim() || undefined
  const branches = expansion.branches ?? []
  const centerSentence = buildCenterSentence(topicTrimmed, patternTopic)

  const centerBox: MindmapBox = {
    id: 1,
    x: 44,
    y: 676,
    w: 248,
    h: 248,
    label: topicTrimmed,
    branch: 'center',
    sentence: centerSentence,
  }

  const boxes: MindmapBox[] = [centerBox]
  const branchLayouts: MindmapBranchLayout[] = []
  const n = branches.length
  let priorTotalItems = 0

  for (let i = 0; i < n; i++) {
    const branch = branches[i]
    const allItems = branch.items ?? []
    const rowH = 1496 / n
    const rowY = 52 + (i + 0.5) * rowH
    const itemW = (858 - 472) / Math.max(1, allItems.length)
    const visibleItems = allItems.slice(0, 4)

    // 重复分支标题取第一条匹配分支的句型；名为 center 的分支触发中心句规则
    const matchedBranch = branches.find((b) => b.title === branch.title)
    const itemLayouts: MindmapItemLayout[] = []

    for (let j = 0; j < visibleItems.length; j++) {
      const label = visibleItems[j]
      const cx = 472 + itemW * (j + 0.5)
      const cy = rowY - 0.08 * rowH
      const rx = Math.min(0.47 * itemW, 82)
      const ry = Math.min(0.34 * rowH, 82)
      const id = boxes.length + 1
      const sentence =
        branch.title === 'center'
          ? centerSentence
          : buildBranchSentence(matchedBranch?.pattern, topicTrimmed, label, patternTopic)

      boxes.push({
        id,
        x: Math.round(cx - rx - 3),
        y: Math.round(cy - ry - 3),
        w: Math.round(2 * rx + 6),
        h: Math.round(2 * ry + 6),
        label,
        branch: branch.title,
        sentence,
      })

      itemLayouts.push({
        boxId: id,
        label,
        cx,
        cy,
        rx,
        ry,
        atlasIndex: priorTotalItems + j,
      })
    }

    priorTotalItems += allItems.length

    branchLayouts.push({
      index: i,
      title: branch.title,
      prefix: i < CIRCLED_NUMS.length ? CIRCLED_NUMS[i] : `(${i + 1})`,
      rowH,
      rowY,
      blankText: buildBlankPattern(branch.pattern, topicTrimmed, patternTopic),
      blankY: rowY + 0.4 * rowH,
      items: itemLayouts,
    })
  }

  return {
    center: {
      cx: 168,
      cy: 800,
      r: 112,
      label: topicTrimmed,
      box: centerBox,
    },
    branchLayouts,
    boxes,
    totalLabels: priorTotalItems,
  }
}

/** 过滤空句后按顺序分配连续内容码（达到上限后重码不回绕）与音频文件名。 */
export function assignContentCodes(boxes: MindmapBox[], aux: AiAuxConfig): MindmapBox[] {
  const clamped = clampAuxConfig(aux)
  const { contentMax } = getAuxLimits(clamped)
  const start = clamped.contentStartCode
  const mapped: MindmapBox[] = []
  let idx = 0

  for (const box of boxes) {
    if (!box.sentence || !box.sentence.trim()) continue
    const code = Math.min(start + idx, contentMax)
    mapped.push({
      ...box,
      contentCode: code,
      audio: `${code}.mp3`,
    })
    idx++
  }

  return mapped
}

/**
 * 复刻 Fct/rle：将原图坐标映射到打印纸面或原图预览坐标，并追加右上角 14mm 入口码区（priority=2）。
 */
export function computeOidRegions(
  boxes: MindmapBox[],
  aux: AiAuxConfig,
  mode: 'print' | 'preview',
): OidRegionsResult {
  const clamped = clampAuxConfig(aux)
  const [P, Q] = getPaperSizeMm(clamped.paper, clamped.orientation)
  const W = MINDMAP_WIDTH
  const H = MINDMAP_HEIGHT
  const dpiNum = Number(clamped.dpi)

  let width: number
  let height: number
  let scale: number
  let offX: number
  let offY: number

  if (mode === 'print') {
    const d = dpiNum / 25.4
    width = Math.max(1, Math.round(P * d))
    height = Math.max(1, Math.round(Q * d))
    scale = Math.min((P - 16) / W, (Q - 16) / H) * d
    offX = (width - W * scale) / 2
    offY = (height - H * scale) / 2
  } else {
    width = W
    height = H
    scale = 1
    offX = 0
    offY = 0
  }

  const regions: OidRegion[] = []
  for (const box of boxes) {
    if (typeof box.contentCode !== 'number') continue
    regions.push({
      oidNumber: box.contentCode - 25000,
      x: Math.round(offX + box.x * scale),
      y: Math.round(offY + box.y * scale),
      w: Math.max(1, Math.round(box.w * scale)),
      h: Math.max(1, Math.round(box.h * scale)),
      priority: 1,
    })
  }

  // 右上角 14mm 入口码，距上、右各 8mm
  const a = width / P
  const entrySize = Math.max(1, Math.round(14 * a))
  regions.push({
    oidNumber: clamped.entryCode,
    x: Math.max(0, Math.round(width - 22 * a)),
    y: Math.round(8 * a),
    w: entrySize,
    h: entrySize,
    priority: 2,
    entry: true,
  })

  return {
    width,
    height,
    scale,
    offX,
    offY,
    paperMm: [P, Q],
    assetDir: `${clamped.dpi}dpi/${clamped.dotSize}x${clamped.dotSize}`,
    regions,
  }
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text)
}

function computeFontSpec(baseSize: number, maxWidth: number, text: string, weight: number): string {
  const cjk = hasCjk(text)
  const coef = cjk ? 1.05 : 0.58
  const px = Math.round(Math.max(11, Math.min(baseSize, maxWidth / Math.max(1, text.length * coef))))
  const family = cjk
    ? '"Kaiti SC", "STKaiti", "Noto Serif CJK SC", serif'
    : '"Comic Sans MS", "Bradley Hand", Georgia, cursive'
  return `${weight} ${px}px ${family}`
}

/**
 * 按规格绘制 900x1600 思维导图（#f8f4ea 纸底 + 种子 20261121 的 5200 个 LCG 噪点 +
 * 中心圆/标题 + 三次贝塞尔连线 + 分支标题 + 等比 contain 词图与词标 + 右对齐赤陶色填空行）。
 */
export function renderMindmapToCanvas(
  canvas: HTMLCanvasElement,
  expansion: TopicExpansion,
  topic: string,
  atlasImg: CanvasImageSource | null,
  rects: SourceRect[],
): MindmapLayoutResult {
  const layout = computeMindmapLayout(expansion, topic)
  if (layout.totalLabels <= 0) {
    throw new Error('没有可绘制的标签')
  }

  canvas.width = MINDMAP_WIDTH
  canvas.height = MINDMAP_HEIGHT
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('无法获取 Canvas 2D 上下文')
  }

  // 1. 米白纸底 + 5200 个 LCG 噪点（种子 20261121）
  ctx.fillStyle = '#f8f4ea'
  ctx.fillRect(0, 0, MINDMAP_WIDTH, MINDMAP_HEIGHT)

  let seed = 20261121
  const nextRand = () => {
    seed = (seed * 1103515245 + 12345) & 2147483647
    return seed / 2147483647
  }
  ctx.fillStyle = 'rgba(120, 96, 70, 0.045)'
  for (let i = 0; i < 5200; i++) {
    const gx = MINDMAP_WIDTH * nextRand()
    const gy = MINDMAP_HEIGHT * nextRand()
    const sz = 0.5 + 1.2 * nextRand()
    ctx.fillRect(gx, gy, sz, sz)
  }

  // 2. 中心圆与主题文字
  const { center } = layout
  ctx.save()
  ctx.beginPath()
  ctx.arc(center.cx, center.cy, center.r, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(181, 101, 74, 0.07)'
  ctx.fill()
  ctx.lineWidth = 2
  ctx.strokeStyle = 'rgba(181, 101, 74, 0.35)'
  ctx.stroke()
  ctx.restore()

  ctx.save()
  ctx.fillStyle = '#3b3630'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = computeFontSpec(40, 200, center.label, 700)
  ctx.fillText(center.label, center.cx, center.cy, 200)
  ctx.restore()

  // 3. 分支连线、标题、词图、词标与填空行
  for (const branch of layout.branchLayouts) {
    // 贝塞尔连线（裁剪在 x <= 328）
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, 328, MINDMAP_HEIGHT)
    ctx.clip()
    ctx.beginPath()
    ctx.moveTo(280, 800)
    ctx.bezierCurveTo(300, 800, 290, branch.rowY, 328, branch.rowY)
    ctx.lineWidth = 3
    ctx.strokeStyle = 'rgba(181, 101, 74, 0.55)'
    ctx.stroke()
    ctx.restore()

    // 分支标题
    const titleText = `${branch.prefix} ${branch.title}`
    ctx.save()
    ctx.fillStyle = '#3b3630'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.font = computeFontSpec(23, 128, titleText, 700)
    ctx.fillText(titleText, 340, branch.rowY, 128)
    ctx.restore()

    // 分支词条图与词标
    for (const item of branch.items) {
      const side = Math.min(1.45 * item.rx, 1.25 * item.ry)
      if (atlasImg && rects.length > 0) {
        const src = rects[Math.min(item.atlasIndex, rects.length - 1)]
        if (src && src.w > 0 && src.h > 0) {
          const scale = Math.min(side / src.w, side / src.h)
          const dw = src.w * scale
          const dh = src.h * scale
          ctx.drawImage(
            atlasImg,
            src.x,
            src.y,
            src.w,
            src.h,
            item.cx - dw / 2,
            item.cy - dh / 2 - 16,
            dw,
            dh,
          )
        }
      }

      const labelMaxW = 1.85 * item.rx
      ctx.save()
      ctx.fillStyle = '#3b3630'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.font = computeFontSpec(20, labelMaxW, item.label, 700)
      ctx.fillText(item.label, item.cx, item.cy + side / 2 + 2, labelMaxW)
      ctx.restore()
    }

    // 分支填空行（右对齐）
    if (branch.blankText) {
      ctx.save()
      ctx.fillStyle = 'rgba(181, 101, 74, 0.9)'
      ctx.textAlign = 'right'
      ctx.textBaseline = 'middle'
      ctx.font = computeFontSpec(24, 386, branch.blankText, 600)
      ctx.fillText(branch.blankText, 858, branch.blankY, 386)
      ctx.restore()
    }
  }

  return layout
}

/** 清理主题作为文件名前缀（保留 ASCII 单词字符与基本汉字，其余替换 `_`，最多 40 字符，空回退 `topic`）。 */
export function sanitizeBundlePrefix(topic: string): string {
  const cleaned = topic
    .trim()
    .replace(/[^\w\u4e00-\u9fff]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return cleaned || 'topic'
}

/** 生成点读包根目录 `说明.txt`，包含入口码、打印参数、音色语速及文件用途说明。 */
export function buildReadmeTxt(mapping: MappingFile): string {
  const safe = sanitizeBundlePrefix(mapping.topic)
  const orientLabel = mapping.oid.orientation === 'landscape' ? '横版' : '竖版'
  const lines = [
    `一词百练点读教辅说明`,
    `==============================`,
    `主题：${mapping.topic}`,
    `【书籍入口编号】${mapping.oid.entryCode}`,
    `铺码开关：${mapping.oid.enabled ? '已启用' : '未启用（无码打印）'}`,
    `打印精度：${mapping.oid.dpi} dpi`,
    `码点大小：${mapping.oid.dotSize}x${mapping.oid.dotSize}`,
    `纸张规格：${mapping.oid.paper}（${orientLabel}）`,
    `内容起始码：${mapping.oid.contentStartCode}`,
    `有效码区数：${mapping.boxes.length}`,
    `配语音色：${mapping.tts.voice}`,
    `配语语速：${mapping.tts.speed}x`,
    ``,
    `包内文件说明：`,
    `- ${safe}-一词百练.pdf：单页打印稿，请按「实际大小（100%）」打印，勿缩放`,
    `- ${safe}-一词百练.png：900x1600 高清原图（无点读码）`,
    `- mapping.json：码区坐标、句子与音频编号映射清单`,
    `- cover.mp3：入口封面朗读音频（对应入口码 ${mapping.oid.entryCode}）`,
    `- 1/<内容码>.mp3：各点读区域对应的句子音频`,
    ``,
  ]
  return lines.join('\r\n')
}
