import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, Plus, Settings2 } from 'lucide-react'
import {
  capabilityNames,
  modelApi,
  protocolNames,
  type Capability,
  type Catalog,
  type Model,
  type Provider,
  type Protocol,
} from '../../api/aiModels'

const input = 'mt-1 w-full rounded-lg border border-card-line bg-white px-3 py-2 text-sm font-normal text-ink'
const secondary =
  'rounded-lg border border-card-line bg-white px-3 py-2 text-sm font-semibold text-ink-soft hover:bg-canvas disabled:opacity-50'
const primary =
  'inline-flex items-center gap-2 rounded-lg bg-amber-700 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-800 disabled:opacity-50'
type Editor = { kind: 'provider'; item: Provider } | { kind: 'model'; item: Model }

function field(label: string, control: ReactNode) {
  return (
    <label className="block text-sm font-semibold text-ink">
      {label}
      {control}
    </label>
  )
}

function SettingsForm({
  editor,
  provider,
  busy,
  submit,
  cancel,
}: {
  editor: Editor
  provider?: Provider
  busy: boolean
  submit: (save: () => Promise<void>) => void
  cancel: () => void
}) {
  const [name, setName] = useState(editor.item.name)
  const [enabled, setEnabled] = useState(editor.item.enabled)
  const [baseUrl, setBaseUrl] = useState(editor.kind === 'provider' ? editor.item.baseUrl : '')
  const [apiKey, setApiKey] = useState('')
  const [modelCode, setModelCode] = useState(editor.kind === 'model' ? editor.item.modelCode : '')
  const [capability, setCapability] = useState<Capability>(
    editor.kind === 'model' ? editor.item.capability : 'LLM',
  )
  const [protocol, setProtocol] = useState<Protocol>(
    editor.kind === 'model' ? editor.item.protocol : 'OPENAI',
  )
  const [makeDefault, setMakeDefault] = useState(false)
  const speech = capability === 'TTS' || capability === 'ASR'
  const canDefault = !speech && enabled && provider?.enabled === true

  function save(e: FormEvent) {
    e.preventDefault()
    if (editor.kind === 'provider') {
      submit(() => modelApi.saveProvider(editor.item.id, { name, baseUrl, apiKey, enabled }))
    } else {
      submit(() =>
        modelApi.saveModel(editor.item.id, {
          providerId: editor.item.providerId,
          name,
          modelCode,
          capability,
          protocol: speech ? 'REGISTERED' : capability === 'LLM' ? 'OPENAI' : protocol,
          enabled,
          makeDefault: canDefault && makeDefault,
        }),
      )
    }
  }

  return (
    <form onSubmit={save} className="max-w-xl space-y-4 rounded-2xl border border-card-line bg-white p-6">
      <h2 className="text-lg font-bold">
        {editor.item.id ? '编辑' : '添加'}
        {editor.kind === 'provider' ? '供应商' : '模型'}
      </h2>
      {field(
        '显示名称',
        <input
          className={input}
          required
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />,
      )}
      {editor.kind === 'provider' ? (
        <>
          {field(
            'API 基础地址',
            <input
              className={input}
              type="url"
              required
              maxLength={512}
              placeholder="https://api.siliconflow.cn/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />,
          )}
          {field(
            'API 密钥',
            <input
              className={input}
              type="password"
              autoComplete="new-password"
              required={!editor.item.id || baseUrl.trim().replace(/\/+$/, '') !== editor.item.baseUrl}
              maxLength={4096}
              placeholder={editor.item.id ? '已配置，留空沿用原密钥' : '输入供应商密钥'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />,
          )}
        </>
      ) : (
        <>
          {field(
            '能力',
            <select
              className={input}
              value={capability}
              onChange={(e) => {
                setCapability(e.target.value as Capability)
                const siliconFlow = provider && new URL(provider.baseUrl).hostname === 'api.siliconflow.cn'
                setProtocol(e.target.value === 'IMAGE' && siliconFlow ? 'SILICONFLOW' : 'OPENAI')
              }}
            >
              {Object.entries(capabilityNames).map(([k, v]) => (
                <option key={k} value={k}>
                  {v} · {k}
                </option>
              ))}
            </select>,
          )}
          {field(
            '厂商模型 ID',
            <input
              className={input}
              required
              maxLength={200}
              placeholder={capability === 'IMAGE' ? 'Kwai-Kolors/Kolors' : '填写供应商提供的模型标识'}
              value={modelCode}
              onChange={(e) => setModelCode(e.target.value)}
            />,
          )}
          {speech ? (
            <p className="text-sm text-ink-soft">语音模型仅供登记。当前配音与识别使用本地 Worker。</p>
          ) : (
            field(
              '调用协议',
              <select
                className={input}
                value={capability === 'LLM' ? 'OPENAI' : protocol}
                onChange={(e) => setProtocol(e.target.value as Protocol)}
              >
                <option value="OPENAI">OpenAI 兼容</option>
                {capability === 'IMAGE' && <option value="SILICONFLOW">硅基流动</option>}
              </select>,
            )
          )}
        </>
      )}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        启用{editor.kind === 'provider' ? '供应商' : '模型'}
      </label>
      {editor.kind === 'model' && canDefault && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={makeDefault || (editor.item.defaultModel && editor.item.capability === capability)}
            disabled={editor.item.defaultModel && editor.item.capability === capability}
            onChange={(e) => setMakeDefault(e.target.checked)}
          />
          设为全站默认{capabilityNames[capability]}模型
        </label>
      )}
      <div className="flex gap-2 pt-2">
        <button className={primary} disabled={busy}>
          保存
        </button>
        <button className={secondary} type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
      </div>
    </form>
  )
}

export default function ModelSettingsPage() {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = useCallback(async () => {
    setError('')
    setCatalog(await modelApi.catalog())
  }, [])
  useEffect(() => {
    void refresh().catch((e) => setError(e.message))
  }, [refresh])

  async function mutate(save: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await save()
      setEditor(null)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }
  function edit(next: Editor) {
    setError('')
    setEditor(next)
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto text-ink">
      <header className="flex h-16 items-center gap-3 border-b border-canvas-line px-8">
        <Settings2 size={20} />
        <h1 className="text-xl font-bold">模型设置</h1>
      </header>
      <div className="mx-auto max-w-5xl space-y-5 px-6 py-7">
        {error && (
          <div role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}{' '}
            <button className="underline" onClick={() => void refresh().catch((e) => setError(e.message))}>
              刷新列表
            </button>
          </div>
        )}
        {editor ? (
          <>
            <button
              disabled={busy}
              className="flex items-center gap-2 text-sm text-ink-soft"
              onClick={() => setEditor(null)}
            >
              <ArrowLeft size={15} />
              返回供应商列表
            </button>
            <SettingsForm
              editor={editor}
              busy={busy}
              provider={editor.kind === 'model' ? catalog?.providers.find((p) => p.id === editor.item.providerId) : undefined}
              submit={mutate}
              cancel={() => setEditor(null)}
            />
          </>
        ) : catalog ? (
          <>
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold">供应商</h2>
              <button
                className={primary}
                disabled={busy}
                onClick={() =>
                  edit({ kind: 'provider', item: { id: '', name: '', baseUrl: '', enabled: true } })
                }
              >
                <Plus size={16} />
                添加供应商
              </button>
            </div>
            {!catalog.providers.length && (
              <p className="rounded-2xl border border-dashed border-card-line p-8 text-center text-sm text-ink-soft">
                尚未配置供应商。添加供应商后，即可登记模型。
              </p>
            )}
            {catalog.providers.map((provider) => (
              <section key={provider.id} className="rounded-2xl border border-card-line bg-white p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="font-bold">
                      {provider.name}
                      {!provider.enabled && ' · 已停用'}
                    </h3>
                    <p className="break-all text-sm text-ink-soft">{provider.baseUrl}</p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      className={secondary}
                      disabled={busy}
                      onClick={() => edit({ kind: 'provider', item: provider })}
                    >
                      编辑供应商
                    </button>
                    <button
                      className={secondary}
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm('删除供应商「' + provider.name + '」及其所有模型？'))
                          void mutate(() => modelApi.removeProvider(provider.id))
                      }}
                    >
                      删除供应商
                    </button>
                  </div>
                </div>
                <ul className="mt-4 divide-y divide-card-line border-t border-card-line">
                  {catalog.models
                    .filter((m) => m.providerId === provider.id)
                    .map((m) => (
                      <li
                        key={m.id}
                        className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                      >
                        <div>
                          <strong>{m.name}</strong>{' '}
                          <span className="text-ink-soft">
                            {capabilityNames[m.capability]}
                            {m.defaultModel && ' · 全站默认'}
                            {(!m.enabled || !provider.enabled) && ' · 已停用'}
                          </span>
                          <p className="break-all text-xs text-ink-soft">
                            {m.modelCode} ·{' '}
                            {m.protocol === 'REGISTERED' ? '已登记，尚未接入' : protocolNames[m.protocol]}
                          </p>
                        </div>
                        <div className="flex gap-3">
                          <button disabled={busy} onClick={() => edit({ kind: 'model', item: m })}>
                            编辑
                          </button>
                          <button
                            className="text-red-700"
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm('删除模型「' + m.name + '」？'))
                                void mutate(() => modelApi.removeModel(m.id))
                            }}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    ))}
                </ul>
                <button
                  className={secondary + ' mt-2'}
                  disabled={busy}
                  onClick={() =>
                    edit({
                      kind: 'model',
                      item: {
                        id: '',
                        providerId: provider.id,
                        name: '',
                        capability: 'LLM',
                        protocol: 'OPENAI',
                        modelCode: '',
                        enabled: true,
                        defaultModel: false,
                      },
                    })
                  }
                >
                  添加模型
                </button>
              </section>
            ))}
          </>
        ) : (
          !error && <p className="text-sm text-ink-soft">正在读取模型配置…</p>
        )}
      </div>
    </div>
  )
}
