import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FolderOpen,
  Grid2x2,
  Image as ImageIcon,
  LayoutGrid,
  Loader2,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  QrCode,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Volume2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import {
  MINDMAP_HEIGHT,
  MINDMAP_WIDTH,
  PAPER_SIZES_MM,
  clampAuxConfig,
  getPaperSizeMm,
} from './mindmapEngine'
import {
  DEFAULT_AI_AUX,
  type AiAuxConfig,
  type AiCreationProject,
  type MindmapBox,
  type RuntimeBundle,
} from './types'

const MIN_SCALE = 0.1
const MAX_SCALE = 8

const PIPELINE_STEPS = [
  { key: 'expand', label: '拓展主题词表', match: '词表' },
  { key: 'atlas', label: '生成插画图集', match: '插画' },
  { key: 'render', label: '绘制思维导图', match: '导图' },
  { key: 'oid', label: '生成点读码层', match: '码层' },
  { key: 'pdf', label: '合成打印 PDF', match: 'PDF' },
  { key: 'tts', label: '合成点读语音', match: '语音' },
  { key: 'zip', label: '组装点读包', match: '点读包' },
  { key: 'draft', label: '保存项目草稿', match: '草稿' },
]

function clamp(v: number, min: number, max: number) {
  return Math.min(max, Math.max(min, v))
}

/** 失焦/回车钳制数字框，样式沿用 SettingsPanel 暖纸张系统 */
function NumField({
  value,
  onCommit,
  min,
  max,
  title,
}: {
  value: number
  onCommit: (v: number) => void
  min: number
  max: number
  title?: string
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])

  const commit = () => {
    const n = text === '' ? NaN : Number(text)
    if (!Number.isFinite(n)) {
      setText(String(value))
      return
    }
    const clamped = clamp(Math.round(n), min, max)
    setText(String(clamped))
    if (clamped !== value) onCommit(clamped)
  }

  return (
    <input
      type="text"
      inputMode="numeric"
      title={title}
      value={text}
      onChange={(e) => setText(e.target.value.replace(/\D/g, ''))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
      }}
      className="w-full rounded-lg border border-canvas-line bg-white px-2.5 py-1.5 text-center text-sm font-bold tabular-nums text-ink shadow-xs outline-none transition-colors focus:border-amber-500"
    />
  )
}

function SegButtonGroup<T extends string>({
  value,
  options,
  onChange,
  disabledValues,
}: {
  value: T
  options: Array<{ value: T; label: string; sub?: string }>
  onChange: (v: T) => void
  disabledValues?: Partial<Record<T, boolean>>
}) {
  return (
    <div className="flex gap-1 rounded-xl bg-canvas-fill p-1">
      {options.map((opt) => {
        const disabled = !!disabledValues?.[opt.value]
        const active = value === opt.value
        return (
          <button
            key={opt.value}
            type="button"
            disabled={disabled}
            onClick={() => !disabled && onChange(opt.value)}
            className={`flex flex-1 flex-col items-center justify-center rounded-lg px-2 py-1.5 text-xs transition-all ${
              active
                ? 'bg-white font-bold text-ink shadow-xs'
                : disabled
                  ? 'cursor-not-allowed text-ink-ghost opacity-55'
                  : 'text-ink-muted hover:text-ink'
            }`}
          >
            <span className="whitespace-nowrap">{opt.label}</span>
            {opt.sub && <span className="mt-0.5 text-[10px] font-normal tabular-nums text-ink-faint">{opt.sub}</span>}
          </button>
        )
      })}
    </div>
  )
}

function AccordionSection({
  id,
  title,
  icon,
  openId,
  onToggle,
  children,
}: {
  id: string
  title: string
  icon: ReactNode
  openId: string
  onToggle: (id: string) => void
  children: ReactNode
}) {
  const isOpen = openId === id
  return (
    <div className="px-2">
      <button
        type="button"
        onClick={() => onToggle(isOpen ? '' : id)}
        className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-2.5 text-sm font-bold text-ink transition-colors ${
          isOpen ? 'bg-canvas-fill' : 'hover:bg-canvas-fill/60'
        }`}
      >
        {icon}
        <span className="flex-1 text-left">{title}</span>
        {isOpen ? <ChevronDown size={15} className="text-ink-soft" /> : <ChevronRight size={15} className="text-ink-soft" />}
      </button>
      {isOpen && <div className="space-y-4 px-2 pb-4 pt-3">{children}</div>}
    </div>
  )
}

function ToggleSwitch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${checked ? 'bg-amber-600' : 'bg-card-line-hover'}`}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-4' : ''
        }`}
      />
    </button>
  )
}

export interface AiStudioViewProps {
  project: AiCreationProject
  runtime: RuntimeBundle | null
  playingBoxId: number | null
  audioNotice?: string | null
  onBack: () => void
  onRetry: () => void
  onRegenerate: () => Promise<void> | void
  onReloadMapping: () => Promise<void> | void
  onRefreshOverlay?: (aux: AiAuxConfig) => Promise<void> | void
  onDownloadOriginalPng?: () => Promise<void> | void
  onPlayBox: (box: MindmapBox) => Promise<void> | void
  onExportBundle: () => Promise<void>
  onDownloadSavedBundle: () => Promise<void> | void
}

export default function AiStudioView({
  project,
  runtime,
  playingBoxId,
  audioNotice,
  onBack,
  onRetry,
  onRegenerate,
  onReloadMapping,
  onRefreshOverlay,
  onDownloadOriginalPng,
  onPlayBox,
  onExportBundle,
  onDownloadSavedBundle,
}: AiStudioViewProps) {
  // 左侧设置栏（单开手风琴，默认展开「规格」）
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [openSection, setOpenSection] = useState<string>('spec')
  const [aux, setAux] = useState<AiAuxConfig>(() => clampAuxConfig(project.aux ?? DEFAULT_AI_AUX))

  // 当切换不同项目时重置面板 aux 状态
  useEffect(() => {
    setAux(clampAuxConfig(project.aux ?? DEFAULT_AI_AUX))
  }, [project.id, project.aux])

  // 图层开关：自动铺码热区（初始 true）与码点纹理（默认 false）
  const [showHotspots, setShowHotspots] = useState(true)
  const [showDots, setShowDots] = useState(false)

  // 点读包导出状态与消息提示
  const [exportingLocal, setExportingLocal] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [visibleAudioNotice, setVisibleAudioNotice] = useState<string | null>(null)

  // 画布缩放、平移、视口尺寸与自然图尺寸
  const viewportRef = useRef<HTMLDivElement>(null)
  const [vpSize, setVpSize] = useState({ w: 0, h: 0 })
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null)
  const [scale, setScale] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [hoveredBox, setHoveredBox] = useState<MindmapBox | null>(null)

  const scaleRef = useRef(scale)
  const panRef = useRef(pan)
  const vpRef = useRef(vpSize)
  const imgSizeRef = useRef(imgSize)
  scaleRef.current = scale
  panRef.current = pan
  vpRef.current = vpSize
  imgSizeRef.current = imgSize

  const dragStateRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)

  const coverUrl = runtime?.coverUrl ?? null
  const boxes = runtime?.boxes ?? []
  const overlayUrl = runtime?.overlayUrl ?? null
  const restoredFromDisk = runtime?.restoredFromDisk ?? false
  const bundleReady = runtime?.bundleReady ?? false
  const busyAction = runtime?.busyAction ?? null
  const hasSavedBundle = Boolean(project.lastBundlePath)
  const saving = exportingLocal || busyAction === 'exporting'
  const regenerating = busyAction === 'regenerating'
  const restoring = busyAction === 'restoring'
  const canRegenerate = Boolean(
    coverUrl &&
      !regenerating &&
      !saving &&
      !restoring &&
      project.status !== 'processing' &&
      (runtime?.expansion?.branches?.length ?? 0) > 0,
  )
  const canShowDotToggle = Boolean(coverUrl && aux.enabled && overlayUrl && !restoredFromDisk)

  // 若码点开关不可用时自动隐藏纹理
  useEffect(() => {
    if (!canShowDotToggle && showDots) setShowDots(false)
  }, [canShowDotToggle, showDots])

  useEffect(() => {
    if (!actionNotice) return
    const t = setTimeout(() => setActionNotice(null), 4000)
    return () => clearTimeout(t)
  }, [actionNotice])

  // 音频提示：正在播放/合成时常驻，异常提示展示 4 秒后自动收起
  useEffect(() => {
    setVisibleAudioNotice(audioNotice ?? null)
    if (!audioNotice || playingBoxId != null) return
    const t = setTimeout(() => setVisibleAudioNotice(null), 4000)
    return () => clearTimeout(t)
  }, [audioNotice, playingBoxId])

  // 计算适窗比例
  const computeFit = useCallback((vp: { w: number; h: number }, img: { w: number; h: number } | null) => {
    const iw = img?.w || MINDMAP_WIDTH
    const ih = img?.h || MINDMAP_HEIGHT
    if (vp.w <= 64 || vp.h <= 64) return 0.5
    return clamp(Math.min((vp.w - 48) / iw, (vp.h - 48) / ih), MIN_SCALE, 1)
  }, [])

  // 平移边界限幅：±max(0, (scaled - vp)/2 + 24)
  const clampPan = useCallback((nextPan: { x: number; y: number }, targetScale: number) => {
    const vp = vpRef.current
    const iw = imgSizeRef.current?.w || MINDMAP_WIDTH
    const ih = imgSizeRef.current?.h || MINDMAP_HEIGHT
    const maxX = Math.max(0, (iw * targetScale - vp.w) / 2 + 24)
    const maxY = Math.max(0, (ih * targetScale - vp.h) / 2 + 24)
    return {
      x: clamp(nextPan.x, -maxX, maxX),
      y: clamp(nextPan.y, -maxY, maxY),
    }
  }, [])

  // 以视口内锚点进行缩放（anchorX/Y 为相对视口中心的偏移，默认 0,0 即视口中心）
  const zoomAt = useCallback(
    (nextScaleRaw: number, anchorOffsetX = 0, anchorOffsetY = 0) => {
      const oldScale = scaleRef.current
      const nextScale = clamp(nextScaleRaw, MIN_SCALE, MAX_SCALE)
      if (Math.abs(nextScale - oldScale) < 1e-6) return
      const ratio = nextScale / oldScale
      const curPan = panRef.current
      const nextPan = clampPan(
        {
          x: anchorOffsetX - (anchorOffsetX - curPan.x) * ratio,
          y: anchorOffsetY - (anchorOffsetY - curPan.y) * ratio,
        },
        nextScale,
      )
      setScale(nextScale)
      setPan(nextPan)
    },
    [clampPan],
  )

  const resetToFit = useCallback(() => {
    const fit = computeFit(vpRef.current, imgSizeRef.current)
    setScale(fit)
    setPan({ x: 0, y: 0 })
  }, [computeFit])

  // 监测视口尺寸变化
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      setVpSize((prev) =>
        Math.abs(prev.w - rect.width) > 1 || Math.abs(prev.h - rect.height) > 1
          ? { w: rect.width, h: rect.height }
          : prev,
      )
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [coverUrl, project.status])

  // 图片变更时解码获取自然尺寸并回到适窗
  const fittedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!coverUrl) {
      setImgSize(null)
      setScale(1)
      setPan({ x: 0, y: 0 })
      fittedKeyRef.current = null
      return
    }
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      const natural = {
        w: img.naturalWidth || MINDMAP_WIDTH,
        h: img.naturalHeight || MINDMAP_HEIGHT,
      }
      setImgSize(natural)
      const vp = vpRef.current
      if (vp.w > 64 && vp.h > 64) {
        const fit = computeFit(vp, natural)
        setScale(fit)
        setPan({ x: 0, y: 0 })
        fittedKeyRef.current = coverUrl
      }
    }
    img.onerror = () => {
      if (!cancelled) setImgSize({ w: MINDMAP_WIDTH, h: MINDMAP_HEIGHT })
    }
    img.src = coverUrl
    return () => {
      cancelled = true
    }
  }, [coverUrl, computeFit])

  // 当视口首次获得有效尺寸且当前图尚未适窗时补一次适窗
  useEffect(() => {
    if (!coverUrl || !imgSize || vpSize.w <= 64 || vpSize.h <= 64) return
    if (fittedKeyRef.current === coverUrl) return
    const fit = computeFit(vpSize, imgSize)
    setScale(fit)
    setPan({ x: 0, y: 0 })
    fittedKeyRef.current = coverUrl
  }, [coverUrl, imgSize, vpSize, computeFit])

  // 非被动滚轮缩放（普通 0.0015，Ctrl 0.006，以鼠标指针为锚）
  useEffect(() => {
    const el = viewportRef.current
    if (!el || !coverUrl) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const anchorX = e.clientX - (rect.left + rect.width / 2)
      const anchorY = e.clientY - (rect.top + rect.height / 2)
      const coeff = e.ctrlKey || e.metaKey ? 0.006 : 0.0015
      const nextScale = scaleRef.current * Math.exp(-e.deltaY * coeff)
      zoomAt(nextScale, anchorX, anchorY)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [coverUrl, zoomAt, project.status])

  const fitScale = useMemo(() => computeFit(vpSize, imgSize), [vpSize, imgSize, computeFit])
  const canDrag = useMemo(() => {
    const iw = imgSize?.w || MINDMAP_WIDTH
    const ih = imgSize?.h || MINDMAP_HEIGHT
    return iw * scale > vpSize.w - 8 || ih * scale > vpSize.h - 8
  }, [imgSize, scale, vpSize])

  function handlePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !canDrag) return
    // 点在悬浮工具栏时不启动画布拖拽
    if ((e.target as HTMLElement).closest('[data-toolbar="true"]')) return
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: panRef.current.x,
      originY: panRef.current.y,
      moved: false,
    }
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragStateRef.current
    if (!d || d.pointerId !== e.pointerId) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved) {
      if (Math.hypot(dx, dy) <= 4) return
      d.moved = true
      setDragging(true)
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.setPointerCapture(e.pointerId)
      }
    }
    setPan(clampPan({ x: d.originX + dx, y: d.originY + dy }, scaleRef.current))
  }

  function handlePointerEnd(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragStateRef.current
    if (!d || d.pointerId !== e.pointerId) return
    dragStateRef.current = null
    setDragging(false)
    if (d.moved) {
      suppressClickRef.current = true
      window.setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  // 双击画布空白背景：命中 SVG 跳过；倍率 > fit * 1.25 回适窗，否则放至 2x（以双击点为锚）
  function handleViewportDoubleClick(e: React.MouseEvent<HTMLDivElement>) {
    if (!coverUrl) return
    if ((e.target as HTMLElement).closest('svg') || (e.target as HTMLElement).closest('[data-toolbar="true"]')) return
    const el = viewportRef.current
    if (!el) return
    if (scaleRef.current > fitScale * 1.25) {
      resetToFit()
      return
    }
    const rect = el.getBoundingClientRect()
    const anchorX = e.clientX - (rect.left + rect.width / 2)
    const anchorY = e.clientY - (rect.top + rect.height / 2)
    zoomAt(2, anchorX, anchorY)
  }

  async function handleDownloadRawPng() {
    if (!coverUrl) return
    if (onDownloadOriginalPng) {
      try {
        await onDownloadOriginalPng()
        setActionNotice(`已开始下载 mindmap-${project.title}.png`)
      } catch (e) {
        setActionNotice((e as Error).message || '原图下载失败')
      }
      return
    }
    const a = document.createElement('a')
    a.href = coverUrl
    a.download = `mindmap-${project.title}.png`
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setActionNotice(`已开始下载 mindmap-${project.title}.png`)
  }

  function handleToggleHotspots() {
    const next = !showHotspots
    setShowHotspots(next)
    if (next) {
      // 仅在内存尚无热区框时向后端同步盘面映射，避免冲掉「换一张」新图
      if (boxes.length === 0) {
        onReloadMapping()
      }
    } else {
      setHoveredBox(null)
    }
  }

  const overlayTimerRef = useRef<number | null>(null)
  useEffect(() => {
    return () => {
      if (overlayTimerRef.current !== null) window.clearTimeout(overlayTimerRef.current)
    }
  }, [])

  function updateAux(patch: Partial<AiAuxConfig>) {
    setAux((prev) => {
      const next = clampAuxConfig({ ...prev, ...patch })
      if (onRefreshOverlay && !restoredFromDisk && coverUrl && boxes.length > 0) {
        if (overlayTimerRef.current !== null) window.clearTimeout(overlayTimerRef.current)
        overlayTimerRef.current = window.setTimeout(() => {
          void onRefreshOverlay(next)
        }, 250)
      }
      return next
    })
  }

  async function handleExportBundle() {
    if (saving || !bundleReady) return
    setExportError(null)
    setExportingLocal(true)
    try {
      await onExportBundle()
      setActionNotice('点读包已生成并开始下载')
    } catch (e) {
      setExportError((e as Error).message || '导出点读包失败，请重试')
    } finally {
      setExportingLocal(false)
    }
  }

  // 计算悬停气泡在视口内的智能避让位置
  const tooltipPos = useMemo(() => {
    if (!hoveredBox || !imgSize || vpSize.w <= 0 || vpSize.h <= 0) return null
    const iw = imgSize.w
    const ih = imgSize.h
    // 将画布坐标转换为视口像素坐标
    const boxCenterX = vpSize.w / 2 + pan.x + (hoveredBox.x + hoveredBox.w / 2 - iw / 2) * scale
    const boxTopY = vpSize.h / 2 + pan.y + (hoveredBox.y - ih / 2) * scale
    const boxBottomY = vpSize.h / 2 + pan.y + (hoveredBox.y + hoveredBox.h - ih / 2) * scale

    const tipW = 280
    const tipH = 96
    const margin = 14
    const left = clamp(boxCenterX - tipW / 2, margin, Math.max(margin, vpSize.w - tipW - margin))
    // 优先显示在热区上方，放不下时自动翻转到下方
    const preferTop = boxTopY - tipH - 12
    const top =
      preferTop >= 68
        ? preferTop
        : Math.min(vpSize.h - tipH - margin, Math.max(68, boxBottomY + 12))
    return { left, top }
  }, [hoveredBox, imgSize, vpSize, pan, scale])

  // 制作中阶段索引计算
  const activeStepIdx = useMemo(() => {
    if (project.status !== 'processing') return -1
    const stage = project.stage ?? ''
    const idx = PIPELINE_STEPS.findIndex((s) => stage.includes(s.match))
    return idx >= 0 ? idx : 0
  }, [project.status, project.stage])

  const [paperW, paperH] = getPaperSizeMm(aux.paper, aux.orientation)
  const entryMax = aux.dotSize === '3' ? 56310 : 56494
  const contentMax = aux.dpi === '600' ? 26000 : 25310
  const playingBox = useMemo(
    () => (playingBoxId != null ? boxes.find((b) => b.id === playingBoxId) ?? null : null),
    [boxes, playingBoxId],
  )

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-canvas">
      {/* 顶部工具栏 */}
      <header className="z-20 flex h-16 shrink-0 items-center justify-between gap-4 border-b border-canvas-line bg-canvas/90 px-6 backdrop-blur">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-card-line bg-white px-3.5 text-sm font-semibold text-ink-muted shadow-2xs transition-colors hover:border-card-line-hover hover:text-ink"
          >
            <ArrowLeft size={15} />
            返回列表
          </button>

          <div className="h-5 w-px shrink-0 bg-canvas-line" />

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-base font-bold text-ink" title={project.title}>
                {project.title}
              </h1>
              <span className="shrink-0 rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-700">
                一词百练
              </span>
              {project.status === 'processing' && (
                <span className="flex shrink-0 items-center gap-1 rounded-full bg-amber-100/80 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                  <Loader2 size={11} className="animate-spin" />
                  制作中…
                </span>
              )}
              {project.status === 'completed' && (
                <span className="flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                  <CheckCircle2 size={11} />
                  已完成
                </span>
              )}
              {project.status === 'failed' && (
                <span className="flex shrink-0 items-center gap-1 rounded-full bg-rose-50 px-2.5 py-0.5 text-[11px] font-semibold text-rose-600">
                  <AlertCircle size={11} />
                  制作失败
                </span>
              )}
              {playingBox && (
                <span className="flex shrink-0 items-center gap-1 rounded-full bg-emerald-600 px-2.5 py-0.5 text-[11px] font-semibold text-white">
                  <Volume2 size={11} />
                  正在播放：{playingBox.label}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-xs text-ink-soft">
              <span>
                {project.ttsVoice} · {project.ttsSpeed.toFixed(1)}×
              </span>
              <span>·</span>
              <span>
                {aux.paper} {aux.orientation === 'portrait' ? '竖版' : '横版'} ({paperW}×{paperH}mm)
              </span>
              {boxes.length > 0 && (
                <>
                  <span>·</span>
                  <span>{boxes.length} 个点读热区</span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* 右侧主操作按钮 */}
        <div className="flex shrink-0 items-center gap-3">
          {hasSavedBundle ? (
            <button
              type="button"
              onClick={() => onDownloadSavedBundle()}
              className="flex h-9 items-center gap-1.5 rounded-full bg-emerald-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-emerald-700"
            >
              <FolderOpen size={15} />
              打开点读包
            </button>
          ) : (
            <button
              type="button"
              disabled={!bundleReady || saving}
              onClick={() => void handleExportBundle()}
              title={
                !bundleReady
                  ? restoredFromDisk
                    ? '当前项目为磁盘恢复态，未包含内存完整包；点击「重新制作」可重新生成点读包'
                    : '自动制作完成并就绪后可导出点读包'
                  : '保存并下载完整点读包 ZIP'
              }
              className="flex h-9 items-center gap-1.5 rounded-full bg-amber-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {saving ? <Loader2 size={15} className="animate-spin" /> : <Package size={15} />}
              {saving ? '导出中…' : '生成点读包'}
            </button>
          )}
        </div>
      </header>

      {/* 主体：左侧可收起设置栏 + 右侧主画布 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧设置栏 */}
        {panelCollapsed ? (
          <aside className="flex w-11 shrink-0 flex-col items-center border-r border-canvas-line bg-canvas pt-3">
            <button
              type="button"
              onClick={() => setPanelCollapsed(false)}
              title="展开设置栏"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-soft transition-colors hover:bg-canvas-fill hover:text-ink"
            >
              <PanelLeftOpen size={16} />
            </button>
          </aside>
        ) : (
          <aside className="flex w-64 shrink-0 flex-col border-r border-canvas-line bg-canvas">
            <div className="flex items-center justify-between px-4 py-3">
              <span className="text-xs font-bold tracking-wider text-ink-soft">教辅参数设置</span>
              <button
                type="button"
                onClick={() => setPanelCollapsed(true)}
                title="收起设置栏"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-soft transition-colors hover:bg-canvas-fill hover:text-ink"
              >
                <PanelLeftClose size={16} />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pb-4">
              {/* 手风琴 1：规格（默认展开） */}
              <AccordionSection
                id="spec"
                title="规格"
                icon={<LayoutGrid size={15} className="text-emerald-600" />}
                openId={openSection}
                onToggle={setOpenSection}
              >
                <div className="space-y-1.5">
                  <div className="text-xs font-bold text-ink-muted">纸张尺寸</div>
                  <SegButtonGroup
                    value={aux.paper}
                    onChange={(paper) => updateAux({ paper })}
                    options={(['A4', 'A5', 'B5'] as const).map((p) => ({
                      value: p,
                      label: p,
                      sub: `${PAPER_SIZES_MM[p][0]}×${PAPER_SIZES_MM[p][1]}`,
                    }))}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-bold text-ink-muted">排版方向</div>
                  <SegButtonGroup
                    value={aux.orientation}
                    onChange={(orientation) => updateAux({ orientation })}
                    options={[
                      { value: 'portrait', label: '竖版' },
                      { value: 'landscape', label: '横版' },
                    ]}
                  />
                </div>

                <div className="rounded-xl border border-canvas-line bg-white px-3 py-2 text-[11px] text-ink-soft">
                  当前打印纸面：
                  <span className="font-bold tabular-nums text-ink">
                    {paperW} × {paperH} mm
                  </span>
                </div>
              </AccordionSection>

              {/* 手风琴 2：铺码设置 */}
              <AccordionSection
                id="oid"
                title="铺码设置"
                icon={<QrCode size={15} className="text-amber-600" />}
                openId={openSection}
                onToggle={setOpenSection}
              >
                <div className="flex items-center justify-between gap-2 rounded-xl border border-canvas-line bg-white px-3 py-2.5">
                  <div>
                    <div className="text-xs font-bold text-ink">启用点读码</div>
                    <div className="text-[11px] text-ink-faint">控制打印码点层合成</div>
                  </div>
                  <ToggleSwitch checked={aux.enabled} onChange={(enabled) => updateAux({ enabled })} label="启用点读码" />
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-bold text-ink-muted">打印精度 (DPI)</div>
                  <SegButtonGroup
                    value={aux.dpi}
                    onChange={(dpi) => updateAux({ dpi })}
                    options={[
                      { value: '600', label: '600 DPI' },
                      { value: '1200', label: '1200 DPI' },
                    ]}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-ink-muted">码点大小</span>
                    {aux.dpi === '1200' && <span className="text-[10px] text-ink-faint">1200 DPI 不支持 1×1</span>}
                  </div>
                  <SegButtonGroup
                    value={aux.dotSize}
                    onChange={(dotSize) => updateAux({ dotSize })}
                    disabledValues={aux.dpi === '1200' ? { '1': true } : undefined}
                    options={[
                      { value: '1', label: '1×1' },
                      { value: '2', label: '2×2' },
                      { value: '3', label: '3×3' },
                    ]}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-bold text-ink-muted">入口码</div>
                  <NumField
                    value={aux.entryCode}
                    min={56001}
                    max={entryMax}
                    title={`有效范围 56001–${entryMax}`}
                    onCommit={(entryCode) => updateAux({ entryCode })}
                  />
                  <div className="text-[11px] text-ink-faint">有效范围：56001 – {entryMax}</div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-bold text-ink-muted">内容起始码</div>
                  <NumField
                    value={aux.contentStartCode}
                    min={25001}
                    max={contentMax}
                    title={`有效范围 25001–${contentMax}`}
                    onCommit={(contentStartCode) => updateAux({ contentStartCode })}
                  />
                  <div className="text-[11px] text-ink-faint">有效范围：25001 – {contentMax}</div>
                </div>

                <p className="rounded-lg bg-canvas-fill/70 px-2.5 py-2 text-[11px] leading-relaxed text-ink-soft">
                  调整参数仅更新当前面板配置，不会自动覆盖已保存的 PDF 或点读包。
                </p>
              </AccordionSection>
            </div>

            <div className="border-t border-canvas-line p-3">
              <button
                type="button"
                onClick={() => updateAux(DEFAULT_AI_AUX)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold text-ink-soft transition-colors hover:bg-canvas-fill hover:text-ink"
              >
                <RotateCcw size={13} />
                恢复默认参数
              </button>
            </div>
          </aside>
        )}

        {/* 右侧主画布预览区 */}
        <section className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[#efeae1]">
          {/* 轻提示与导出错误消息 */}
          {(actionNotice || visibleAudioNotice || exportError) && (
            <div className="pointer-events-none absolute right-5 top-4 z-30 flex flex-col items-end gap-2">
              {exportError && (
                <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-rose-200 bg-white/95 px-3.5 py-1.5 text-xs font-semibold text-rose-700 shadow-sm backdrop-blur">
                  <AlertCircle size={13} className="shrink-0" />
                  <span>{exportError}</span>
                  <button
                    type="button"
                    onClick={() => setExportError(null)}
                    aria-label="关闭错误提示"
                    className="ml-0.5 text-rose-400 hover:text-rose-700"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}
              {actionNotice && (
                <div className="rounded-full border border-emerald-200 bg-white/95 px-3.5 py-1.5 text-xs font-semibold text-emerald-700 shadow-sm backdrop-blur">
                  {actionNotice}
                </div>
              )}
              {visibleAudioNotice && (
                <div
                  className={`rounded-full border bg-white/95 px-3.5 py-1.5 text-xs font-semibold shadow-sm backdrop-blur ${
                    playingBoxId == null
                      ? 'border-rose-200 text-rose-700'
                      : 'border-amber-200 text-amber-800'
                  }`}
                >
                  {visibleAudioNotice}
                </div>
              )}
            </div>
          )}

          {/* 分支 A：制作中 */}
          {project.status === 'processing' ? (
            <div className="flex flex-1 items-center justify-center p-8">
              <div className="w-full max-w-lg rounded-3xl border border-card-line bg-white p-8 shadow-sm">
                <div className="flex items-center gap-3.5">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-amber-50 text-amber-600">
                    <Sparkles size={24} className="animate-pulse" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-lg font-bold text-ink">正在制作「{project.title}」</h2>
                    <p className="mt-0.5 text-sm text-amber-700">{project.stage || '正在初始化后台任务…'}</p>
                  </div>
                </div>

                {/* 阶段步骤条 */}
                <div className="mt-6 grid grid-cols-2 gap-2.5">
                  {PIPELINE_STEPS.map((step, i) => {
                    const done = activeStepIdx > i
                    const current = activeStepIdx === i
                    return (
                      <div
                        key={step.key}
                        className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 text-xs transition-colors ${
                          current
                            ? 'border-amber-300 bg-amber-50/70 font-bold text-amber-900'
                            : done
                              ? 'border-emerald-200 bg-emerald-50/50 text-emerald-800'
                              : 'border-canvas-line bg-canvas/60 text-ink-faint'
                        }`}
                      >
                        {done ? (
                          <CheckCircle2 size={14} className="shrink-0 text-emerald-600" />
                        ) : current ? (
                          <Loader2 size={14} className="shrink-0 animate-spin text-amber-600" />
                        ) : (
                          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-card-line text-[9px]">
                            {i + 1}
                          </span>
                        )}
                        <span className="truncate">{step.label}</span>
                      </div>
                    )
                  })}
                </div>

                <div className="mt-6 flex items-center justify-between rounded-2xl bg-canvas px-4 py-3 text-xs text-ink-soft">
                  <span>制作任务在后台运行，点击「返回列表」不会中断进度。</span>
                  <button
                    type="button"
                    onClick={onBack}
                    className="shrink-0 font-bold text-amber-700 hover:underline"
                  >
                    先回列表
                  </button>
                </div>
              </div>
            </div>
          ) : project.status === 'failed' ? (
            /* 分支 B：失败态 */
            <div className="flex flex-1 items-center justify-center p-8">
              <div className="w-full max-w-md rounded-3xl border border-rose-200 bg-white p-8 text-center shadow-sm">
                <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-50 text-rose-500">
                  <AlertCircle size={28} />
                </div>
                <h2 className="text-lg font-bold text-ink">制作未能完成</h2>
                <p className="mt-2 rounded-xl bg-rose-50/70 px-4 py-3 text-sm leading-relaxed text-rose-700">
                  {project.error || '制作过程中发生未知错误，请重试。'}
                </p>
                <div className="mt-6 flex items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={onBack}
                    className="rounded-full border border-card-line bg-white px-4 py-2 text-sm font-semibold text-ink-muted hover:bg-canvas"
                  >
                    返回列表
                  </button>
                  <button
                    type="button"
                    onClick={onRetry}
                    className="flex items-center gap-1.5 rounded-full bg-amber-600 px-5 py-2 text-sm font-bold text-white shadow-sm hover:bg-amber-700"
                  >
                    <RefreshCw size={15} />
                    重新制作
                  </button>
                </div>
              </div>
            </div>
          ) : (
            /* 分支 C：交互预览画布 */
            <>
              {/* 画布悬浮工具栏（有图时显示） */}
              {coverUrl && (
                <div
                  data-toolbar="true"
                  className="absolute left-1/2 top-4 z-20 flex w-max max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-1 overflow-x-auto whitespace-nowrap rounded-full border border-card-line bg-white/95 px-2.5 py-1.5 shadow-md backdrop-blur"
                >
                  <button
                    type="button"
                    onClick={() => zoomAt(scaleRef.current / 1.4)}
                    title="缩小"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink"
                  >
                    <ZoomOut size={15} />
                  </button>
                  <button
                    type="button"
                    onClick={resetToFit}
                    title="点击恢复适应窗口"
                    className="min-w-[48px] shrink-0 whitespace-nowrap rounded-full px-2 py-1 text-center text-xs font-bold tabular-nums text-ink transition-colors hover:bg-canvas-fill"
                  >
                    {Math.round(scale * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={() => zoomAt(1)}
                    title="原始尺寸 1:1"
                    className="shrink-0 whitespace-nowrap rounded-full px-2 py-1 text-xs font-semibold text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink"
                  >
                    1:1
                  </button>
                  <button
                    type="button"
                    onClick={() => zoomAt(scaleRef.current * 1.4)}
                    title="放大"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink"
                  >
                    <ZoomIn size={15} />
                  </button>

                  <div className="mx-1 h-4 w-px shrink-0 bg-canvas-line" />

                  <button
                    type="button"
                    disabled={!canRegenerate}
                    onClick={() => onRegenerate()}
                    title={
                      !canRegenerate
                        ? '仅当当前会话保有词表分支且空闲时可重绘插画'
                        : '保持当前词表，重新生成一组插画并重排导图'
                    }
                    className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs font-semibold text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {regenerating ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                    换一张
                  </button>

                  <button
                    type="button"
                    onClick={handleDownloadRawPng}
                    title={`下载无码原图 mindmap-${project.title}.png`}
                    className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs font-semibold text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink"
                  >
                    <Download size={13} />
                    原图 PNG
                  </button>

                  <div className="mx-1 h-4 w-px shrink-0 bg-canvas-line" />

                  <button
                    type="button"
                    onClick={handleToggleHotspots}
                    className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs font-semibold transition-colors ${
                      showHotspots
                        ? 'bg-amber-100 text-amber-800 hover:bg-amber-200/80'
                        : 'text-ink-soft hover:bg-canvas-fill hover:text-ink'
                    }`}
                    title={showHotspots ? '隐藏自动铺码点读热区' : '显示自动铺码点读热区'}
                  >
                    <QrCode size={13} />
                    自动铺码
                  </button>

                  {canShowDotToggle && (
                    <button
                      type="button"
                      onClick={() => setShowDots((v) => !v)}
                      className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs font-semibold transition-colors ${
                        showDots
                          ? 'bg-ink text-white hover:bg-ink/90'
                          : 'text-ink-soft hover:bg-canvas-fill hover:text-ink'
                      }`}
                      title="切换 OID 码点纹理预览"
                    >
                      <Grid2x2 size={13} />
                      码点
                    </button>
                  )}
                </div>
              )}

              {/* 交互画布视口 */}
              <div
                ref={viewportRef}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                onDoubleClick={handleViewportDoubleClick}
                className={`relative flex flex-1 select-none items-center justify-center overflow-hidden ${
                  canDrag ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-default'
                }`}
                style={{
                  backgroundImage: 'radial-gradient(rgba(91, 85, 76, 0.14) 1px, transparent 1px)',
                  backgroundSize: '20px 20px',
                }}
              >
                {!coverUrl ? (
                  <div className="flex flex-col items-center gap-3 text-center">
                    {restoring ? (
                      <>
                        <Loader2 size={28} className="animate-spin text-amber-600" />
                        <div className="text-sm font-medium text-ink-soft">正在从项目存储恢复封面与点读热区…</div>
                      </>
                    ) : (
                      <>
                        <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-white text-ink-faint shadow-xs">
                          <ImageIcon size={30} />
                        </div>
                        <div className="text-sm font-bold text-ink">暂未加载到导图封面</div>
                        <p className="max-w-xs text-xs text-ink-soft">
                          可尝试重新加载草稿，或点击「重新制作」生成全新思维导图。
                        </p>
                        <div className="mt-1 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onReloadMapping()}
                            className="rounded-full border border-card-line bg-white px-4 py-1.5 text-xs font-semibold text-ink-muted hover:bg-canvas"
                          >
                            重新加载
                          </button>
                          <button
                            type="button"
                            onClick={onRetry}
                            className="rounded-full bg-amber-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-amber-700"
                          >
                            重新制作
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ) : !imgSize ? (
                  <div className="flex items-center gap-2 text-sm text-ink-soft">
                    <Loader2 size={20} className="animate-spin text-amber-600" />
                    加载导图尺寸中…
                  </div>
                ) : (
                  <div
                    className="relative shrink-0 origin-center rounded-sm bg-white shadow-[0_18px_48px_rgba(31,27,22,0.16)] ring-1 ring-black/5"
                    style={{
                      width: imgSize.w,
                      height: imgSize.h,
                      transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
                    }}
                  >
                    {/* 导图原图 */}
                    <img
                      src={coverUrl}
                      alt={project.title}
                      draggable={false}
                      className="pointer-events-none block h-full w-full select-none"
                    />

                    {/* OID 码点预览纹理层 */}
                    {canShowDotToggle && showDots && overlayUrl && (
                      <img
                        src={overlayUrl}
                        alt=""
                        draggable={false}
                        className="pointer-events-none absolute inset-0 h-full w-full select-none opacity-85 mix-blend-multiply"
                      />
                    )}

                    {/* 900×1600 坐标系 SVG 热区叠加层 */}
                    {showHotspots && boxes.length > 0 && (
                      <svg
                        viewBox={`0 0 ${imgSize.w} ${imgSize.h}`}
                        className="absolute inset-0 h-full w-full"
                      >
                        {boxes.map((box) => {
                          const isHovered = hoveredBox?.id === box.id
                          const isPlaying = playingBoxId === box.id
                          const clickable = Boolean(box.sentence?.trim())
                          return (
                            <g
                              key={box.id}
                              onMouseEnter={() => setHoveredBox(box)}
                              onMouseLeave={() => setHoveredBox((cur) => (cur?.id === box.id ? null : cur))}
                              onClick={(e) => {
                                e.stopPropagation()
                                if (suppressClickRef.current) return
                                onPlayBox(box)
                              }}
                              className={clickable ? 'cursor-pointer' : 'cursor-default'}
                            >
                              <rect
                                x={box.x}
                                y={box.y}
                                width={box.w}
                                height={box.h}
                                rx={12}
                                ry={12}
                                fill={
                                  isPlaying
                                    ? 'rgba(16, 185, 129, 0.22)'
                                    : isHovered
                                      ? 'rgba(245, 158, 11, 0.18)'
                                      : 'rgba(217, 119, 6, 0.025)'
                                }
                                stroke={
                                  isPlaying
                                    ? '#059669'
                                    : isHovered
                                      ? '#d97706'
                                      : 'rgba(180, 83, 9, 0.14)'
                                }
                                strokeWidth={isPlaying ? 4 : isHovered ? 3 : 1.5}
                                strokeDasharray={isPlaying || isHovered ? undefined : '6 4'}
                                className={isPlaying ? 'animate-pulse transition-all duration-150' : 'transition-all duration-150'}
                              />
                              {(isHovered || isPlaying) && box.contentCode != null && (
                                <g className="pointer-events-none">
                                  <rect
                                    x={box.x + 6}
                                    y={box.y + 6}
                                    width={62}
                                    height={20}
                                    rx={6}
                                    fill={isPlaying ? '#059669' : '#d97706'}
                                  />
                                  <text
                                    x={box.x + 37}
                                    y={box.y + 20}
                                    textAnchor="middle"
                                    fill="#ffffff"
                                    fontSize="11"
                                    fontWeight="700"
                                  >
                                    #{box.contentCode}
                                  </text>
                                </g>
                              )}
                            </g>
                          )
                        })}
                      </svg>
                    )}

                    {/* 重绘中遮罩 */}
                    {regenerating && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-white/75 backdrop-blur-[2px]">
                        <Loader2 size={36} className="animate-spin text-amber-600" />
                        <span className="rounded-full bg-white px-4 py-1.5 text-sm font-bold text-ink shadow-sm">
                          正在重新生成插画并排版…
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* 悬停句子智能避让浮层 */}
                {hoveredBox && tooltipPos && (
                  <div
                    className="pointer-events-none absolute z-30 w-[280px] rounded-2xl border border-card-line bg-white/95 p-3 shadow-xl backdrop-blur"
                    style={{ left: tooltipPos.left, top: tooltipPos.top }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-xs font-bold text-ink">{hoveredBox.label}</span>
                        {hoveredBox.branch && hoveredBox.branch !== hoveredBox.label && (
                          <span className="shrink-0 rounded bg-canvas-fill px-1.5 py-0.5 text-[10px] font-medium text-ink-soft">
                            {hoveredBox.branch}
                          </span>
                        )}
                      </div>
                      {hoveredBox.contentCode != null && (
                        <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-700">
                          OID {hoveredBox.contentCode}
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 break-words text-xs leading-relaxed text-ink-muted">
                      {hoveredBox.sentence?.trim() ? hoveredBox.sentence : '该词条暂无可朗读句型'}
                    </p>
                    <div className="mt-1.5 flex items-center gap-1 text-[10px] font-semibold text-amber-700">
                      <Volume2 size={11} />
                      <span>{playingBoxId === hoveredBox.id ? '正在朗读该句…' : '点击热区即可朗读'}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* 底部状态信息条 */}
              <div className="flex h-9 shrink-0 items-center justify-between border-t border-canvas-line bg-canvas/90 px-5 text-[11px] text-ink-soft">
                <div className="flex items-center gap-3">
                  <span>滚轮缩放 · 拖动平移 · 双击空白缩放/复位 · 点击热区朗读</span>
                </div>
                <div className="flex items-center gap-3">
                  {restoredFromDisk && !hasSavedBundle && (
                    <span className="text-amber-700">
                      已从历史草稿恢复预览（支持点读试听，若需导出点读包请点击重新制作）
                    </span>
                  )}
                  {project.lastBundlePath && (
                    <span className="font-medium text-emerald-700">已保存：{project.lastBundlePath}</span>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
