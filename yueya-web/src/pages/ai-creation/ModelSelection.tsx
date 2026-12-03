import { useEffect, useState } from 'react'
import { modelApi, type ModelOption } from '../../api/aiModels'

export interface ModelSelection {
  llmModelId?: string
  imageModelId?: string
}

export function useModelSelection(initial: ModelSelection = {}, imageOnly = false) {
  const [options, setOptions] = useState<ModelOption[]>([])
  const [selection, setSelection] = useState<ModelSelection>(initial)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    setLoaded(false)
    modelApi
      .options()
      .then((items) => {
        if (!active) return
        setOptions(items)
        setSelection((previous) => ({
          llmModelId: previous.llmModelId ?? items.find((m) => m.capability === 'LLM' && m.defaultModel)?.id,
          imageModelId:
            previous.imageModelId ?? items.find((m) => m.capability === 'IMAGE' && m.defaultModel)?.id,
        }))
        setLoaded(true)
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [attempt])
  const valid = (id: string | undefined, cap: ModelOption['capability']) =>
    id ? options.some((m) => m.id === id && m.capability === cap) : !options.some((m) => m.capability === cap)
  return {
    selection,
    setSelection,
    options,
    loaded,
    error,
    reload: () => setAttempt((n) => n + 1),
    imageOnly,
    ready:
      loaded && valid(selection.imageModelId, 'IMAGE') && (imageOnly || valid(selection.llmModelId, 'LLM')),
  }
}

export function ModelFields({ state }: { state: ReturnType<typeof useModelSelection> }) {
  if (state.error)
    return (
      <p role="alert" className="text-sm text-red-700">
        {state.error}{' '}
        <button type="button" className="underline" onClick={state.reload}>
          重新加载模型
        </button>
      </p>
    )
  if (!state.loaded) return <p className="text-sm text-ink-soft">正在读取可用模型…</p>
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(['LLM', 'IMAGE'] as const)
        .filter((c) => !state.imageOnly || c === 'IMAGE')
        .map((cap) => {
          const key = cap === 'LLM' ? 'llmModelId' : 'imageModelId'
          const items = state.options.filter((m) => m.capability === cap)
          const id = state.selection[key]
          const missing = id && !items.some((m) => m.id === id)
          return (
            <label className="text-xs font-bold text-ink-soft" key={cap}>
              {cap === 'LLM' ? '文本模型' : '生图模型'}
              <select
                className="mt-1 block w-full rounded-lg border border-card-line bg-white px-2 py-2 text-sm text-ink"
                value={id ?? ''}
                onChange={(e) =>
                  state.setSelection({ ...state.selection, [key]: e.target.value || undefined })
                }
              >
                {missing && (
                  <option value={id} disabled>
                    原模型已停用或删除，请重选
                  </option>
                )}
                {!items.length && <option value="">未配置远程模型（使用系统设置）</option>}
                {items.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.providerName} / {m.name}
                    {m.defaultModel ? '（默认）' : ''}
                  </option>
                ))}
              </select>
            </label>
          )
        })}
    </div>
  )
}

export function RetryModelsDialog({
  initial,
  imageOnly,
  onRun,
  onClose,
}: {
  initial: ModelSelection
  imageOnly: boolean
  onRun: (value: ModelSelection) => void
  onClose: () => void
}) {
  const models = useModelSelection(initial, imageOnly)
  return (
    <div
      className="fixed inset-0 z-[120] grid place-items-center bg-ink/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="选择重试模型"
    >
      <div className="w-full max-w-lg space-y-5 rounded-2xl bg-white p-6 shadow-xl">
        <h2 className="text-lg font-bold">选择重试模型</h2>
        <ModelFields state={models} />
        <div className="flex justify-end gap-3 text-sm">
          <button onClick={onClose}>取消</button>
          <button
            disabled={!models.ready}
            className="rounded-lg bg-amber-700 px-4 py-2 text-white disabled:opacity-50"
            onClick={() => onRun(models.selection)}
          >
            保存并重试
          </button>
        </div>
      </div>
    </div>
  )
}
