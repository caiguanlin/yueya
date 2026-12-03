import { ModelFields, useModelSelection, type ModelSelection } from './ModelSelection'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Lock, Pause, Play, Sparkles, Volume2, X } from 'lucide-react'
import { AI_SPEEDS, AI_VOICES, type AiVoiceName } from './types'

const VOICE_DESC: Record<AiVoiceName, { tag: string; desc: string }> = {
  Bella: { tag: '舒缓清晰', desc: '慢速柔和，适合启蒙跟读' },
  Luna: { tag: '温和自然', desc: '娓娓道来，标准绘本叙事' },
  Rosie: { tag: '轻柔甜美', desc: '亲切温暖，适合日常故事' },
  Kiki: { tag: '清脆活泼', desc: '元气明快，充满童趣活力' },
  Jasper: { tag: '沉稳标准', desc: '咬字清晰，自然故事旁白' },
  Bruno: { tag: '低沉醇厚', desc: '嗓音磁性，适合睡前故事' },
  Hugo: { tag: '清爽明快', desc: '轻松自然，节奏轻快' },
  Leo: { tag: '慢速圆润', desc: '字正腔圆，适合逐句跟读' },
}

const SAMPLE_SENTENCE = 'Good morning! Let us read a wonderful story together.'

export interface CreateAiPayload extends ModelSelection {
  topic: string
  ttsVoice: AiVoiceName
  ttsSpeed: number
}

interface Props {
  open: boolean
  onClose: () => void
  onCreate: (payload: CreateAiPayload) => void
}

export default function CreateAiDialog({ open, onClose, onCreate }: Props) {
  const models = useModelSelection()
  const [topic, setTopic] = useState('')
  const [voice, setVoice] = useState<AiVoiceName>('Bella')
  const [speed, setSpeed] = useState<number>(1.0)
  const [playingVoice, setPlayingVoice] = useState<AiVoiceName | null>(null)
  const [progress, setProgress] = useState(0)
  const [previewError, setPreviewError] = useState<string | null>(null)

  const inputRef = useRef<HTMLInputElement>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  const femaleVoices = useMemo(() => AI_VOICES.filter((v) => v.gender === 'female'), [])
  const maleVoices = useMemo(() => AI_VOICES.filter((v) => v.gender === 'male'), [])

  function stopSample() {
    const cur = audioRef.current
    if (cur) {
      cur.onended = null
      cur.ontimeupdate = null
      cur.onerror = null
      cur.pause()
      audioRef.current = null
    }
    setPlayingVoice(null)
    setProgress(0)
  }

  // 每次打开重置表单与播放态，并聚焦主题输入框
  useEffect(() => {
    if (open) {
      setTopic('')
      setVoice('Bella')
      setSpeed(1.0)
      setPreviewError(null)
      stopSample()
      requestAnimationFrame(() => inputRef.current?.focus())
    } else {
      stopSample()
    }
  }, [open])

  // 卸载时确保停止试听音频
  useEffect(() => () => stopSample(), [])

  // 试听播放中拖动语速实时生效
  useEffect(() => {
    if (playingVoice && audioRef.current) {
      audioRef.current.playbackRate = speed
    }
  }, [speed, playingVoice])

  // Escape 关闭弹窗
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopSample()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const trimmed = topic.trim()
  const canSubmit = trimmed.length > 0 && models.ready

  function togglePlaySample(targetVoice: AiVoiceName) {
    setPreviewError(null)
    if (playingVoice === targetVoice) {
      stopSample()
      return
    }
    stopSample()
    const item = AI_VOICES.find((v) => v.name === targetVoice)
    const rawUrl = item?.sampleUrl ?? `/tts-samples/${encodeURIComponent(targetVoice)}.mp3`
    const src = rawUrl.startsWith('/') ? `${import.meta.env.BASE_URL}${rawUrl.slice(1)}` : rawUrl
    const audio = new Audio(src)
    audio.playbackRate = speed
    audio.ontimeupdate = () => {
      if (audio.duration && Number.isFinite(audio.duration)) {
        setProgress(Math.min(1, audio.currentTime / audio.duration))
      }
    }
    audio.onended = () => stopSample()
    audio.onerror = () => {
      stopSample()
      setPreviewError(`音色 ${targetVoice} 试听样本加载失败`)
    }
    audioRef.current = audio
    setPlayingVoice(targetVoice)
    audio.play().catch(() => {
      stopSample()
      setPreviewError(`音色 ${targetVoice} 试听播放失败，请重试`)
    })
  }

  function handleClose() {
    stopSample()
    onClose()
  }

  function handleSubmit() {
    if (!canSubmit) return
    stopSample()
    onCreate({
      ...models.selection,
      topic: trimmed,
      ttsVoice: voice,
      ttsSpeed: speed,
    })
  }

  const speedIndex = Math.max(
    0,
    AI_SPEEDS.findIndex((s) => Math.abs(s - speed) < 0.001),
  )

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-ink/40 p-4 backdrop-blur-[2px]"
      onClick={handleClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-ai-dialog-title"
    >
      <div
        className="flex max-h-[90vh] w-full max-w-[520px] flex-col overflow-hidden rounded-3xl border border-card-line bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div className="flex items-center justify-between border-b border-canvas-line bg-canvas/70 px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-100/90 text-amber-700">
              <Sparkles size={17} />
            </div>
            <div>
              <h2 id="create-ai-dialog-title" className="text-base font-bold text-ink">
                新建自制教辅项目
              </h2>
              <p className="text-[11px] text-ink-soft">自动拓展主题词表、绘制插画导图并生成点读语音</p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="关闭"
            className="flex h-8 w-8 items-center justify-center rounded-full text-ink-soft transition-colors hover:bg-canvas-fill hover:text-ink"
          >
            <X size={18} />
          </button>
        </div>

        {/* 表单内容 */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          {/* 1. 项目类型 */}
          <section>
            <div className="mb-2 flex items-center gap-1.5 text-xs font-bold text-ink-soft">
              <span className="text-amber-600">01</span>
              <span>项目类型</span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="relative flex flex-col gap-1 rounded-2xl border-2 border-amber-500 bg-amber-50/50 p-3.5 text-left">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-sm font-bold text-ink">
                    <Sparkles size={15} className="text-amber-600" />
                    一词百练
                  </span>
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-amber-500 text-white">
                    <Check size={12} strokeWidth={3} />
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-ink-soft">
                  以一个英文主题为核心，自动延展 7 组分支词汇、句型插画导图与点读音频
                </p>
              </div>

              <button
                type="button"
                disabled
                className="flex cursor-not-allowed flex-col gap-1 rounded-2xl border border-dashed border-card-line bg-canvas/80 p-3.5 text-left opacity-65"
              >
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-sm font-bold text-ink-soft">
                    <Lock size={14} className="text-ink-faint" />
                    更多类型
                  </span>
                  <span className="rounded-full bg-canvas-fill px-2 py-0.5 text-[10px] font-semibold text-ink-soft">
                    敬请期待
                  </span>
                </div>
                <p className="text-[11px] leading-relaxed text-ink-faint">
                  自然拼读卡片、绘本词汇墙等更多 AI 教辅模板即将上线
                </p>
              </button>
            </div>
          </section>

          <ModelFields state={models} />

          {/* 2. 主题词 */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-bold text-ink-soft">
                <span className="text-amber-600">02</span>
                <span>主题词</span>
              </div>
              <span className="text-[11px] text-ink-faint">建议输入英文单词，如 Animals / Apple / Tree</span>
            </div>
            <input
              ref={inputRef}
              autoFocus
              type="text"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  handleSubmit()
                }
              }}
              placeholder="输入主题词，例如 Animals、Apple、School..."
              className="w-full rounded-xl border border-card-line bg-canvas/40 px-4 py-2.5 text-sm font-medium text-ink outline-none transition-colors placeholder:text-ink-faint focus:border-amber-500 focus:bg-white"
            />
          </section>

          {/* 3. 配音音色与语速 */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-bold text-ink-soft">
                <span className="text-amber-600">03</span>
                <span>配音音色与语速</span>
              </div>
              <span className="flex items-center gap-1 text-[11px] text-ink-faint">
                <Volume2 size={12} /> 点击播放按钮可试听音色
              </span>
            </div>

            <div className="space-y-3.5 rounded-2xl border border-canvas-line bg-canvas/55 p-3.5">
              {/* 女声 / 男声 分组 */}
              {(
                [
                  ['女声', femaleVoices],
                  ['男声', maleVoices],
                ] as const
              ).map(([groupLabel, list]) => (
                <div key={groupLabel} className="space-y-1.5">
                  <div className="text-[11px] font-bold tracking-wider text-ink-soft">{groupLabel}</div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {list.map((v) => {
                      const active = voice === v.name
                      const speaking = playingVoice === v.name
                      return (
                        <div
                          key={v.name}
                          onClick={() => setVoice(v.name)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setVoice(v.name)
                            }
                          }}
                          className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-xl border px-2.5 py-2 transition-all ${
                            active
                              ? 'border-amber-500 bg-white text-ink shadow-sm ring-2 ring-amber-100'
                              : 'border-card-line/80 bg-white/80 text-ink-muted hover:border-card-line-hover hover:bg-white'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1 text-xs font-bold">
                              <span className="truncate">{v.name}</span>
                              {speaking && (
                                <span className="inline-flex h-2.5 items-end gap-[1.5px] text-amber-600" aria-hidden="true">
                                  <span className="tts-eq-bar h-full w-[1.5px] rounded-full bg-current" style={{ animationDelay: '0ms' }} />
                                  <span className="tts-eq-bar h-full w-[1.5px] rounded-full bg-current" style={{ animationDelay: '180ms' }} />
                                  <span className="tts-eq-bar h-full w-[1.5px] rounded-full bg-current" style={{ animationDelay: '360ms' }} />
                                </span>
                              )}
                            </div>
                            <div className="truncate text-[10px] text-ink-soft">{VOICE_DESC[v.name]?.tag}</div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setVoice(v.name)
                              togglePlaySample(v.name)
                            }}
                            title={speaking ? `停止试听 ${v.name}` : `试听 ${v.name}`}
                            aria-label={speaking ? `停止试听 ${v.name}` : `试听 ${v.name}`}
                            className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors ${
                              speaking
                                ? 'bg-amber-600 text-white'
                                : active
                                  ? 'bg-amber-100 text-amber-700 hover:bg-amber-200'
                                  : 'bg-canvas-fill text-ink-soft hover:bg-amber-100 hover:text-amber-700'
                            }`}
                          >
                            {speaking ? <Pause size={11} /> : <Play size={11} className="translate-x-[0.5px]" />}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ))}

              {/* 当前音色试听卡片 */}
              <div className="rounded-xl border border-canvas-line bg-white px-3 py-2.5">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => togglePlaySample(voice)}
                    aria-label={playingVoice === voice ? `停止试听 ${voice}` : `试听 ${voice}`}
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors ${
                      playingVoice === voice
                        ? 'bg-amber-600 text-white shadow-sm'
                        : 'bg-amber-100 text-amber-700 hover:bg-amber-200'
                    }`}
                  >
                    {playingVoice === voice ? <Pause size={12} /> : <Play size={12} className="translate-x-[0.5px]" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-bold text-ink">{voice}</span>
                      <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">
                        {VOICE_DESC[voice]?.tag}
                      </span>
                      <span className="truncate text-[11px] text-ink-soft">{VOICE_DESC[voice]?.desc}</span>
                    </div>
                    <p className="mt-0.5 truncate text-[11px] italic text-ink-faint">“{SAMPLE_SENTENCE}”</p>
                  </div>
                </div>
                <div className="mt-2 h-1 overflow-hidden rounded-full bg-canvas-fill">
                  <div
                    className="h-full rounded-full bg-amber-500 transition-[width] duration-100"
                    style={{ width: `${playingVoice === voice ? Math.max(4, Math.round(progress * 100)) : 0}%` }}
                  />
                </div>
                {previewError && <p className="mt-1.5 text-[11px] text-rose-600">{previewError}</p>}
              </div>

              {/* 语速 0.5x - 1.5x (11档) */}
              <div className="space-y-2 border-t border-canvas-line pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-ink-muted">朗读语速</span>
                  <span className="rounded-full bg-white px-2.5 py-0.5 text-xs font-bold tabular-nums text-amber-700 shadow-xs ring-1 ring-card-line">
                    {speed.toFixed(1)}×
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={AI_SPEEDS.length - 1}
                  step={1}
                  value={speedIndex}
                  onChange={(e) => setSpeed(AI_SPEEDS[Number(e.target.value)] ?? 1.0)}
                  aria-label="朗读语速"
                  className="w-full cursor-pointer accent-amber-600"
                />
                <div className="flex justify-between text-[10px] tabular-nums text-ink-faint">
                  <span>0.5× 慢速</span>
                  <span>1.0× 标准</span>
                  <span>1.5× 快速</span>
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* 底部操作条 */}
        <div className="flex items-center justify-end gap-2.5 border-t border-canvas-line bg-canvas/60 px-6 py-4">
          <button
            type="button"
            onClick={handleClose}
            className="rounded-full px-4 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={handleSubmit}
            className="flex items-center gap-1.5 rounded-full bg-amber-600 px-5 py-2 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Sparkles size={15} />
            创建项目
          </button>
        </div>
      </div>
    </div>
  )
}
