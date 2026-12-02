import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { AlertTriangle, AudioLines, BookOpen, Cloud, Cpu, Loader2, Music, Pause, Play, Sparkles, Volume2, X } from 'lucide-react'
import { projectApi, uploadToOss } from '../../api/books'
import type { AudioMode } from '../../api/types'
import { IMAGE_EXT, imagesToPdf, naturalSort, titleFromImages } from './imagesToPdf'

const MODES: { value: AudioMode; name: string; desc: string; icon: typeof Music }[] = [
  { value: 'single', name: '单音频铺码', desc: '一书一音 · 自动识别句子级时间戳', icon: Music },
  { value: 'multi', name: '多音频铺码', desc: '一码一音 · 上传多段音频，创建后在辅码页面手动铺码 · 无需识别文字', icon: AudioLines },
  { value: 'tts', name: '无音频铺码', desc: '一句一码 · OCR 文本由本地 KittenTTS 自动配音 · 离线免费', icon: BookOpen },
]

const VOICES = {
  女声: ['Bella', 'Luna', 'Rosie', 'Kiki'],
  男声: ['Jasper', 'Bruno', 'Hugo', 'Leo'],
}

const TTS_SAMPLE_TEXT = 'Good morning! Let us read a wonderful story together.'

const VOICE_META: Record<string, { tag: string; desc: string }> = {
  Bella: { tag: '舒缓清晰', desc: '慢速柔和，适合启蒙跟读' },
  Luna: { tag: '温和自然', desc: '娓娓道来，标准绘本叙事' },
  Rosie: { tag: '轻柔甜美', desc: '亲切温暖，适合日常故事' },
  Kiki: { tag: '清脆活泼', desc: '元气明快，充满童趣活力' },
  Jasper: { tag: '沉稳标准', desc: '咬字清晰，自然故事旁白' },
  Bruno: { tag: '低沉醇厚', desc: '嗓音磁性，适合睡前故事' },
  Hugo: { tag: '清爽明快', desc: '轻松自然，节奏轻快' },
  Leo: { tag: '慢速圆润', desc: '字正腔圆，适合逐句跟读' },
}

const stem = (name: string) => name.replace(/\.[^.]+$/, '')
const BOOK_ACCEPT = '.pdf,application/pdf,.jpg,.jpeg,.png,.webp,.bmp,.gif,.tif,.tiff,image/*'

interface Props {
  open: boolean
  folderId: string | null
  onClose: () => void
  onCreated: () => void
}

export default function CreateBookDialog({ open, folderId, onClose, onCreated }: Props) {
  const [mode, setMode] = useState<AudioMode>('single')
  const [title, setTitle] = useState('')
  const [book, setBook] = useState<File | null>(null)
  const [bookNote, setBookNote] = useState<string | null>(null)
  const [composing, setComposing] = useState(false)
  const [audio, setAudio] = useState<File | null>(null)
  const [multiAudios, setMultiAudios] = useState<File[]>([])
  const [model, setModel] = useState<'cloud' | 'local'>('local')
  const [voice, setVoice] = useState('Bella')
  const [speed, setSpeed] = useState(1)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [audioDuration, setAudioDuration] = useState<number | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [ttsPlaying, setTtsPlaying] = useState<string | null>(null)
  const [ttsProgress, setTtsProgress] = useState(0)
  const [ttsPreviewError, setTtsPreviewError] = useState<string | null>(null)
  const bookInput = useRef<HTMLInputElement>(null)
  const player = useRef<HTMLAudioElement | null>(null)
  const playerBlobUrl = useRef<string | null>(null)
  const drag = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null)

  function stopPlayback() {
    if (player.current) {
      player.current.onended = null
      player.current.ontimeupdate = null
      player.current.onerror = null
      player.current.pause()
      player.current = null
    }
    if (playerBlobUrl.current) {
      URL.revokeObjectURL(playerBlobUrl.current)
      playerBlobUrl.current = null
    }
    setPlaying(null)
    setTtsPlaying(null)
    setTtsProgress(0)
  }

  const sortedMulti = useMemo(() => naturalSort(multiAudios), [multiAudios])

  const canSubmit = useMemo(() => {
    if (!book || busy || composing) return false
    if (mode === 'single' && !audio) return false
    if (mode === 'multi' && multiAudios.length === 0) return false
    return true
  }, [book, busy, composing, mode, audio, multiAudios])

  // 整书音频时长用于估算云端积分
  useEffect(() => {
    if (!audio) {
      setAudioDuration(null)
      return
    }
    const url = URL.createObjectURL(audio)
    const a = new Audio()
    a.preload = 'metadata'
    a.onloadedmetadata = () => setAudioDuration(Number.isFinite(a.duration) ? a.duration : null)
    a.src = url
    return () => URL.revokeObjectURL(url)
  }, [audio])

  // 试听 TTS 音色时，拖动语速滑条实时生效
  useEffect(() => {
    if (ttsPlaying && player.current) {
      player.current.playbackRate = speed
    }
  }, [speed, ttsPlaying])

  useEffect(() => {
    if (!open) {
      stopPlayback()
      setTtsPreviewError(null)
      setOffset({ x: 0, y: 0 })
    }
  }, [open])

  useEffect(() => () => stopPlayback(), [])

  if (!open) return null

  function reset() {
    setMode('single')
    setTitle('')
    setBook(null)
    setBookNote(null)
    setAudio(null)
    setMultiAudios([])
    setModel('local')
    setVoice('Bella')
    setSpeed(1)
    setProgress(null)
    setError(null)
  }

  async function pickBook(list: FileList | null) {
    const files = Array.from(list ?? [])
    if (files.length === 0) return
    setError(null)
    setBookNote(null)
    if (files.some((f) => /\.epub$/i.test(f.name))) {
      setError('已不再支持 EPUB，请使用 PDF 或图片作为书籍源')
      return
    }
    // 校验规则与错误文字照原版主进程 select-book-source（main.js 1014–1088）
    const pdfCount = files.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf').length
    if (pdfCount > 0) {
      if (files.length > 1 || pdfCount > 1) {
        setError('PDF 请一次选择一个（图片才可多选，且不要与 PDF 混选）')
        return
      }
      setBook(files[0])
      return
    }
    if (!files.every((f) => IMAGE_EXT.test(f.name))) {
      setError('仅支持 PDF / 图片（.jpg .jpeg .png .webp .bmp .gif .tif .tiff）')
      return
    }
    const images = files
    setComposing(true)
    setBookNote(`正在合成 PDF 0/${images.length}…`)
    try {
      const blob = await imagesToPdf(images, (d, t) => setBookNote(`正在合成 PDF ${d}/${t}…`))
      const name = titleFromImages(naturalSort(images))
      setBook(new File([blob], `${name}.pdf`, { type: 'application/pdf' }))
      setBookNote(`${images.length} 张图片 → 已按文件名顺序合成 PDF（每张一页）`)
    } catch (e) {
      setBook(null)
      setBookNote(null)
      setError((e as Error).message || '图片合成 PDF 失败')
    } finally {
      setComposing(false)
    }
  }

  function togglePlay(f: File) {
    if (playing === f.name) {
      stopPlayback()
      return
    }
    stopPlayback()
    const url = URL.createObjectURL(f)
    const a = new Audio(url)
    playerBlobUrl.current = url
    a.onended = () => stopPlayback()
    a.play().catch(() => stopPlayback())
    player.current = a
    setPlaying(f.name)
  }

  function playVoiceSample(v: string) {
    setTtsPreviewError(null)
    if (ttsPlaying === v) {
      stopPlayback()
      return
    }
    stopPlayback()
    const src = `${import.meta.env.BASE_URL}tts-samples/${encodeURIComponent(v)}.mp3`
    const a = new Audio(src)
    a.playbackRate = speed
    a.ontimeupdate = () => {
      if (a.duration && Number.isFinite(a.duration)) {
        setTtsProgress(Math.min(1, a.currentTime / a.duration))
      }
    }
    a.onended = () => stopPlayback()
    a.onerror = () => {
      stopPlayback()
      setTtsPreviewError(`音色 ${v} 试听样本加载失败`)
    }
    player.current = a
    setTtsPlaying(v)
    a.play().catch(() => {
      stopPlayback()
      setTtsPreviewError(`音色 ${v} 播放失败，请重试`)
    })
  }

  function selectVoice(v: string) {
    setVoice(v)
    playVoiceSample(v)
  }

  async function submit() {
    if (!book) return
    setBusy(true)
    setError(null)
    stopPlayback()
    try {
      setProgress('创建项目…')
      const project = await projectApi.create({
        title: title.trim() || stem(book.name),
        sourceFileName: book.name,
        folderId,
        audioMode: mode,
        ...(mode === 'tts' ? { ttsVoice: voice, ttsSpeed: speed } : {}),
      })

      const upload = async (kind: 'source' | 'audio' | 'multi_audio', file: File, label: string) => {
        const policy = await projectApi.uploadPolicy(project.id, kind, file.name)
        try {
          await uploadToOss(policy, file, (r) => setProgress(`上传${label} ${Math.round(r * 100)}%`))
        } catch (e) {
          const msg = (e as Error).message || '上传失败'
          throw new Error(msg.startsWith('上传失败') ? `${label}${msg}` : `${label}上传失败：${msg}`)
        }
        return policy.key
      }

      const sourceFileKey = await upload('source', book, '书籍')
      let audioFileKey: string | undefined
      let audioFiles: { fileKey: string; originalName: string }[] | undefined
      if (mode === 'single' && audio) audioFileKey = await upload('audio', audio, '音频')
      if (mode === 'multi') {
        audioFiles = []
        for (const [i, f] of sortedMulti.entries()) {
          audioFiles.push({
            fileKey: await upload('multi_audio', f, `音频 ${i + 1}/${sortedMulti.length}`),
            originalName: f.name,
          })
        }
      }

      setProgress('提交制作…')
      await projectApi.submit(project.id, { sourceFileKey, audioFileKey, audioFiles })
      reset()
      onCreated()
      onClose()
    } catch (e) {
      // 失败保留输入，便于修正后重试
      setError((e as Error).message)
      setProgress(null)
    } finally {
      setBusy(false)
    }
  }

  function onDragStart(e: ReactPointerEvent<HTMLDivElement>) {
    if (busy || (e.target as HTMLElement).closest('button')) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { sx: e.clientX, sy: e.clientY, ox: offset.x, oy: offset.y }
  }
  function onDragMove(e: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d) return
    setOffset({ x: d.ox + e.clientX - d.sx, y: d.oy + e.clientY - d.sy })
  }
  function onDragEnd(e: ReactPointerEvent<HTMLDivElement>) {
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }

  // 分组标题照原版 dk 组件（index-CpWPkl9w.js 3639757）：编号 + 标题，无必填标记
  const sectionTitle = (no: string, text: string) => (
    <div className="mb-2 flex items-center gap-1 text-xs font-bold text-slate-500">
      <span className="text-emerald-600">{no}</span>
      {text}
    </div>
  )

  const estCost = audioDuration ? Math.max(20, Math.ceil(audioDuration / 60) * 20) : null
  const dropzone =
    'block w-full cursor-pointer truncate rounded-lg border border-dashed border-slate-300 px-3 py-3 text-left text-sm text-slate-500 hover:border-emerald-500 hover:bg-emerald-50/40'

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4" onClick={() => !busy && onClose()}>
      <div
        className="dialog-enter flex max-h-[90vh] w-full max-w-[448px] flex-col rounded-2xl bg-white shadow-2xl"
        style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className={`flex select-none items-center justify-between border-b border-slate-100 px-5 pb-3 pt-4 ${busy ? '' : 'cursor-move'}`}
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragEnd}
        >
          <h2 className="text-base font-bold text-slate-800">制作绘本项目</h2>
          <button disabled={busy} onClick={onClose} className="text-slate-400 hover:text-slate-600 disabled:opacity-40" aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 space-y-[14px] overflow-y-auto px-5 py-[14px]">
          <section>
            {sectionTitle('01', '铺码模式')}
            <div className="grid grid-cols-3 gap-2">
              {MODES.map(({ value, name, icon: Icon }) => (
                <button
                  key={value}
                  disabled={busy}
                  onClick={() => {
                    stopPlayback()
                    setTtsPreviewError(null)
                    setMode(value)
                  }}
                  className={`flex flex-col items-center gap-1 rounded-lg border px-2 py-2 text-xs font-bold transition-colors disabled:cursor-not-allowed ${
                    mode === value
                      ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                      : 'border-slate-200 text-slate-600 hover:border-slate-300'
                  }`}
                >
                  <Icon size={16} />
                  {name}
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-500">{MODES.find((m) => m.value === mode)!.desc}</p>
          </section>

          <section>
            {sectionTitle('02', '项目信息')}
            <input
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={book ? stem(book.name) : '选择书籍后自动填写'}
              className="mb-2 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-emerald-500 disabled:bg-slate-50"
            />
            <input
              ref={bookInput}
              type="file"
              accept={BOOK_ACCEPT}
              multiple
              hidden
              onChange={(e) => {
                pickBook(e.target.files)
                e.target.value = ''
              }}
            />
            <button disabled={busy || composing} onClick={() => bookInput.current?.click()} className={dropzone}>
              {composing ? (
                <span className="flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin" />
                  {bookNote}
                </span>
              ) : book ? (
                <span className="text-slate-700">{book.name}</span>
              ) : (
                // 必填标记照原版 DJ 组件（3640126）：标签右侧灰色小字
                <span>
                  书籍文件（PDF / 图片）<span className="ml-1 text-[10px] text-slate-400">必填</span>
                </span>
              )}
            </button>
            {!composing && bookNote && <p className="mt-1 text-xs text-emerald-600">{bookNote}</p>}
            {!book && !composing && <p className="mt-1 text-xs text-slate-400">PDF 或多选图片（自动按顺序合成）</p>}
          </section>

          <section>
            {/* 03 标题照原版（3653366 单音频 / 3657566 多音频 / 3652441 TTS） */}
            {sectionTitle('03', mode === 'single' ? '音频与识别模型' : mode === 'tts' ? '自动配音' : '音频文件')}
            {mode === 'single' && (
              <div className="space-y-2">
                <label className={dropzone}>
                  {audio ? (
                    <span className="text-slate-700">{audio.name}</span>
                  ) : (
                    // 标签与必填标记照原版（3653424）。原版 DJ 的默认说明"点击右侧按钮选择文件"不照搬：复刻这里整块可点，没有右侧按钮
                    <span>
                      音频文件（整书朗读）<span className="ml-1 text-[10px] text-slate-400">必填</span>
                    </span>
                  )}
                  <input type="file" accept="audio/*" hidden disabled={busy} onChange={(e) => setAudio(e.target.files?.[0] ?? null)} />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    disabled={busy}
                    onClick={() => setModel('local')}
                    className={`rounded-lg border p-2 text-left text-xs ${
                      model === 'local' ? 'border-emerald-500 bg-emerald-50' : 'border-slate-200'
                    }`}
                  >
                    <div className="flex items-center gap-1 font-bold text-slate-700">
                      <Cpu size={14} /> 本地模型
                    </div>
                    <div className="mt-1 text-slate-500">离线运行 · 免费</div>
                  </button>
                  <button
                    disabled
                    title="云端模型暂未开放"
                    className="cursor-not-allowed rounded-lg border border-slate-200 bg-slate-50 p-2 text-left text-xs opacity-60"
                  >
                    <div className="flex items-center gap-1 font-bold text-slate-500">
                      <Cloud size={14} /> 云端模型
                      <span className="rounded bg-slate-200 px-1 text-[10px] text-slate-500">暂未开放</span>
                    </div>
                    <div className="mt-1 text-slate-400">句子级时间戳</div>
                    <div className="mt-0.5 text-slate-400">{estCost ? `预计消耗 ${estCost} 积分` : '20 积分 / 60 秒'}</div>
                  </button>
                </div>
                {model === 'local' && (
                  <p className="flex items-center gap-1 text-xs text-amber-600">
                    <AlertTriangle size={12} /> 本地模型需在工具箱下载后使用，未下载时将由服务端处理
                  </p>
                )}
              </div>
            )}
            {mode === 'multi' && (
              <>
                <div className="flex gap-2">
                  <label className={`${dropzone} flex-1`}>
                    {multiAudios.length === 0 ? (
                      // 标签与必填标记照原版多音频字段（3656228 附近）
                      <span>
                        音频文件（可多选）<span className="ml-1 text-[10px] text-slate-400">必填</span>
                      </span>
                    ) : (
                      <span className="text-slate-700">
                        <span className="mr-1 rounded bg-emerald-100 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700">
                          已选 {sortedMulti.length} 个
                        </span>
                        {sortedMulti
                          .slice(0, 3)
                          .map((f) => f.name)
                          .join('、') + (sortedMulti.length > 3 ? ` 等 ${sortedMulti.length} 个` : '')}
                      </span>
                    )}
                    <input
                      type="file"
                      accept="audio/*"
                      multiple
                      hidden
                      disabled={busy}
                      onChange={(e) => {
                        const files = Array.from(e.target.files ?? [])
                        setMultiAudios((prev) => [...prev, ...files])
                        e.target.value = ''
                      }}
                    />
                  </label>
                  {multiAudios.length > 0 && (
                    <button
                      disabled={busy}
                      onClick={() => {
                        stopPlayback()
                        setMultiAudios([])
                      }}
                      className="px-2 text-xs text-slate-500 hover:text-rose-500"
                      title="清空已选音频"
                    >
                      清空
                    </button>
                  )}
                </div>
                <p className="mt-1 text-xs text-slate-400">每个文件对应一个码点，如每页/每句一段 mp3</p>
                {/* 绿色"手动铺码"提示照原版（3657566 附近），文字逐字照抄 */}
                <div className="flex items-start gap-2 rounded-lg border border-emerald-100 bg-emerald-50/50 px-3 py-2">
                  <Sparkles size={12} className="mt-0.5 shrink-0 text-emerald-500" />
                  <p className="text-[10px] leading-relaxed text-emerald-700">
                    创建后在「辅码 → 手动铺码」里：点击音频试听，把音频拖到书页位置（或在页面上划出区域）即完成该处铺码 ·{' '}
                    <span className="font-bold">免识别 · 免费</span>
                  </p>
                </div>
                {sortedMulti.length > 0 && (
                  <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto rounded-lg border border-slate-100 p-1">
                    {sortedMulti.map((f, i) => (
                      <li key={`${f.name}-${i}`} className="flex items-center gap-2 rounded px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">
                        <span className="w-6 text-right font-mono text-slate-400">{i + 1}</span>
                        <span className="flex-1 truncate">{f.name}</span>
                        <button onClick={() => togglePlay(f)} className="text-slate-400 hover:text-emerald-600" aria-label="试听">
                          {playing === f.name ? <Pause size={14} /> : <Play size={14} />}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {mode === 'tts' && (
              // 结构与样式照原版（3652441 起）：合成音色两组按钮 + 试听预览条 + 语速滑条包在白卡里，绿色提示在卡外
              <div className="space-y-2">
                <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-3">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-[11px] font-bold text-slate-500">合成音色（英文）</span>
                      <span className="flex items-center gap-1 text-[10px] text-slate-400">
                        <Volume2 size={11} /> 点击音色即试听
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {Object.entries(VOICES).map(([group, list]) => (
                        <div key={group} className="flex flex-wrap items-center gap-1.5">
                          <span className="w-8 shrink-0 text-[9px] font-bold uppercase tracking-wider text-slate-400">{group}</span>
                          {list.map((v) => {
                            const active = voice === v
                            const speaking = ttsPlaying === v
                            return (
                              <button
                                key={v}
                                type="button"
                                disabled={busy}
                                onClick={() => selectVoice(v)}
                                title={`${v} · ${VOICE_META[v]?.tag ?? ''}（点击试听）`}
                                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-bold transition-all ${
                                  active
                                    ? 'border-emerald-500 bg-emerald-500 text-white'
                                    : 'border-slate-200 bg-white text-slate-500 hover:border-emerald-300 hover:text-emerald-700'
                                }`}
                              >
                                <span>{v}</span>
                                {speaking && (
                                  <span className="inline-flex h-2.5 items-end gap-[1.5px]" aria-hidden="true">
                                    <span className="tts-eq-bar h-full w-[1.5px] rounded-full bg-current" style={{ animationDelay: '0ms' }} />
                                    <span className="tts-eq-bar h-full w-[1.5px] rounded-full bg-current" style={{ animationDelay: '180ms' }} />
                                    <span className="tts-eq-bar h-full w-[1.5px] rounded-full bg-current" style={{ animationDelay: '360ms' }} />
                                  </span>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      ))}
                    </div>
                  </div>
                  {/* 当前选中音色试听卡片：展示声音风格、样句与播放进度，并与下方语速实时联动 */}
                  <div className="rounded-lg border border-slate-100 bg-slate-50/80 px-2.5 py-2">
                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => playVoiceSample(voice)}
                        aria-label={ttsPlaying === voice ? `停止试听 ${voice}` : `试听 ${voice}`}
                        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-40 ${
                          ttsPlaying === voice
                            ? 'bg-emerald-600 text-white shadow-sm'
                            : 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200'
                        }`}
                      >
                        {ttsPlaying === voice ? <Pause size={12} /> : <Play size={12} className="translate-x-[0.5px]" />}
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-bold text-slate-700">{voice}</span>
                          {VOICE_META[voice] && (
                            <span className="rounded bg-emerald-100/80 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700">
                              {VOICE_META[voice].tag}
                            </span>
                          )}
                          <span className="truncate text-[10px] text-slate-400">{VOICE_META[voice]?.desc}</span>
                        </div>
                        <p className="mt-0.5 truncate text-[10px] italic text-slate-500">“{TTS_SAMPLE_TEXT}”</p>
                      </div>
                    </div>
                    <div className="mt-2 h-1 overflow-hidden rounded-full bg-slate-200/80">
                      <div
                        className="h-full rounded-full bg-emerald-500 transition-[width] duration-100"
                        style={{ width: `${ttsPlaying === voice ? Math.max(4, Math.round(ttsProgress * 100)) : 0}%` }}
                      />
                    </div>
                    {ttsPreviewError && <p className="mt-1 text-[10px] text-rose-500">{ttsPreviewError}</p>}
                  </div>
                  <div className="flex items-center gap-3 border-t border-slate-100 pt-2.5">
                    <span className="shrink-0 text-[11px] font-bold text-slate-500">语速</span>
                    <input
                      type="range"
                      min={0.5}
                      max={1.5}
                      step={0.1}
                      value={speed}
                      disabled={busy}
                      onChange={(e) => setSpeed(Number(e.target.value))}
                      className="flex-1 accent-emerald-500"
                    />
                    <span className="w-9 text-right text-[11px] font-bold tabular-nums text-slate-800">{speed.toFixed(1)}x</span>
                  </div>
                </div>
                <div className="flex items-center gap-2 rounded-lg border border-emerald-100 bg-emerald-50/50 px-3 py-2">
                  <Sparkles size={12} className="shrink-0 text-emerald-500" />
                  <p className="text-[10px] leading-relaxed text-emerald-700">
                    本地 KittenTTS 按 OCR 出的句子逐句合成 · 离线运行 · <span className="font-bold">免费</span>
                  </p>
                </div>
              </div>
            )}
          </section>

          {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-600">{error}</div>}
          {progress && <div className="text-xs text-slate-500">{progress}</div>}
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-[14px]">
          <button disabled={busy} onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 disabled:opacity-40">
            取消
          </button>
          <button
            disabled={!canSubmit}
            onClick={submit}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            {busy ? '创建中…' : '开始制作'}
          </button>
        </div>
      </div>
    </div>
  )
}
