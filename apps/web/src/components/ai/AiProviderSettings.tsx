import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { RotateCcw } from 'lucide-react'
import { api } from '../../lib/endpoints'
import type { AiProviderEntry, AiProviderInput, AiProviderKind, AiProviderSettings } from '../../lib/ai/types'
import Select from '../ui/Select'

/**
 * Admin-only workspace provider settings.
 *
 * The panel edits one surface at a time (`chat` or `image`). The server sends
 * only a safe snapshot: `hasKey` says whether a credential exists, never the
 * credential itself, so the Key field is always a write-only local draft. It is
 * blank on load, after a save and after any failure, which is also what makes
 * the conditional "leave blank to keep" placeholder meaningful.
 */

type Props = {
  token: string
  /** Called after a save or reset so the shell reloads `/ai/status`. */
  onChanged: () => void
}

type Draft = {
  baseUrl: string
  model: string
  apiKey: string
  responsesModel: string
  imageEditEnabled: boolean
}

type Drafts = Record<AiProviderKind, Draft>

const TABS: ReadonlyArray<{ kind: AiProviderKind; label: string }> = [
  { kind: 'chat', label: '对话' },
  { kind: 'image', label: '生图' },
]

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError'
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return '网络异常，请稍后重试。'
}

/** Failures are shown without a raw response body; the key is never echoed. */
function describeError(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status
  if (status === 401 || status === 403) return '权限不足：只有管理员可以读取或修改服务商配置。'
  if (status === 404) return '配置接口不可用：当前服务端未提供该管理路由。'
  return messageOf(error)
}

/** A fresh form always starts with an empty Key field. */
function draftsFrom(settings: AiProviderSettings): Drafts {
  return {
    chat: {
      baseUrl: settings.chat.baseUrl,
      model: settings.chat.model,
      apiKey: '',
      responsesModel: settings.chat.source === 'workspace' ? settings.chat.responsesModel ?? '' : '',
      imageEditEnabled: false,
    },
    image: {
      baseUrl: settings.image.baseUrl,
      model: settings.image.model,
      apiKey: '',
      responsesModel: '',
      imageEditEnabled: settings.image.source === 'workspace' && settings.image.imageEditEnabled === true,
    },
  }
}

/**
 * Mirrors the server's URL rule closely enough to explain a rejection before
 * the request is sent: HTTPS, no embedded credentials, no query or fragment.
 * The copy asks for a public HTTPS address because the server, not the browser,
 * makes the upstream call.
 */
function baseUrlError(value: string): string | null {
  const text = value.trim()
  if (!text) return '请填写服务商地址。'
  if (text.length > 2000) return '服务商地址过长。'
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:') return '请使用 HTTPS 服务商地址。'
    if (!url.hostname) return '服务商地址缺少主机名。'
    if (url.username || url.password) return '服务商地址不能包含账号或密码。'
    if (url.search || url.hash) return '服务商地址不能包含查询参数或片段。'
  } catch {
    return '请填写完整的服务商地址，例如 https://api.example.com/v1。'
  }
  return null
}

function sourceLabel(entry: AiProviderEntry): string {
  if (entry.source === 'workspace') return '当前生效：工作区保存的配置。'
  if (entry.source === 'environment') return '当前生效：部署配置；保存后由工作区接管。'
  return '当前尚未配置服务商；保存后开始生效。'
}

export default function AiProviderSettings({ token, onChanged }: Props) {
  const baseId = useId()
  const panelId = `${baseId}-panel`
  const tabId = (kind: AiProviderKind) => `${baseId}-${kind}-tab`
  const tabRefs = useRef<Record<AiProviderKind, HTMLButtonElement | null>>({ chat: null, image: null })

  const [settings, setSettings] = useState<AiProviderSettings | null>(null)
  const [drafts, setDrafts] = useState<Drafts | null>(null)
  const [target, setTarget] = useState<AiProviderKind>('chat')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [modelList, setModelList] = useState<{ kind: AiProviderKind; baseUrl: string; models: string[]; state: 'success' | 'empty' } | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [manualMode, setManualMode] = useState<Record<AiProviderKind, { model: boolean; responses: boolean }>>({ chat: { model: false, responses: false }, image: { model: false, responses: false } })
  const modelsController = useRef<AbortController | null>(null)
  const modelsRun = useRef(0)

  useEffect(() => () => { modelsRun.current++; modelsController.current?.abort() }, [])

  const applySettings = useCallback((next: AiProviderSettings) => {
    setSettings(next)
    setDrafts(draftsFrom(next))
  }, [])

  const load = useCallback(async (signal?: AbortSignal) => {
    modelsRun.current++
    modelsController.current?.abort()
    modelsController.current = null
    setModelsLoading(false)
    setModelList(null)
    setModelsError(null)
    setLoading(true)
    setLoadError(null)
    setSettings(null)
    setDrafts(null)
    try {
      const next = await api.aiProviderSettings(token, signal)
      if (signal?.aborted) return
      applySettings(next)
    } catch (caught) {
      if (isAbort(caught) || signal?.aborted) return
      setLoadError(describeError(caught))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [applySettings, token])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const entry = settings?.[target] ?? null
  const draft = drafts?.[target] ?? null

  const sameWorkspaceUrl = Boolean(
    entry && draft && entry.source === 'workspace' && draft.baseUrl.trim() === entry.baseUrl.trim(),
  )
  // A blank Key is only a "keep the saved one" instruction when the workspace
  // already owns this exact URL; a first override or a changed URL needs a key.
  const keepSavedKey = Boolean(sameWorkspaceUrl && entry?.hasKey)

  const patchDraft = (patch: Partial<Draft>) => {
    if ('baseUrl' in patch || 'apiKey' in patch) {
      modelsRun.current++
      modelsController.current?.abort()
      modelsController.current = null
      setModelsLoading(false)
      setModelList(null)
      setModelsError(null)
      setManualMode(previous => ({ ...previous, [target]: { model: false, responses: false } }))
    }
    setDrafts(previous => previous
      ? { ...previous, [target]: { ...previous[target], ...patch } }
      : previous)
    setNotice(null)
    setError(null)
  }

  /** Any failure leaves the write-only Key field empty. */
  const blankKey = useCallback(() => {
    setDrafts(previous => previous
      ? { ...previous, [target]: { ...previous[target], apiKey: '' } }
      : previous)
  }, [target])

  const selectTarget = (next: AiProviderKind) => {
    if (next === target) return
    setTarget(next)
    modelsRun.current++
    modelsController.current?.abort()
    modelsController.current = null
    setModelsLoading(false)
    setModelList(null)
    setModelsError(null)
    setManualMode(previous => ({ ...previous, [next]: { model: false, responses: false } }))
    setConfirmReset(false)
    setNotice(null)
    setError(null)
  }

  const fetchModels = async () => {
    if (!draft || !entry || modelsLoading) return
    const urlError = baseUrlError(draft.baseUrl)
    if (urlError) { setModelsError(urlError); setModelList(null); return }
    const usingSavedKey = draft.baseUrl.trim() === entry.baseUrl.trim() && entry.source === 'workspace' && entry.hasKey && !draft.apiKey.trim()
    if (!usingSavedKey && !draft.apiKey.trim()) { setModelsError('请输入 API Key，或使用当前已保存配置的地址。'); setModelList(null); return }
    modelsController.current?.abort()
    const controller = new AbortController()
    modelsController.current = controller
    const run = ++modelsRun.current
    setModelsLoading(true)
    setModelsError(null)
    setModelList(null)
    try {
      const result = await api.aiProviderModels(token, target, {
        baseUrl: draft.baseUrl.trim(),
        ...(!usingSavedKey ? { apiKey: draft.apiKey } : {}),
      }, controller.signal)
      if (controller.signal.aborted || run !== modelsRun.current) return
      const models = Array.isArray(result.models) ? [...new Set(result.models.filter(model => typeof model === 'string' && model.trim()))] : []
      if (result.baseUrl && result.baseUrl !== draft.baseUrl.trim()) patchDraft({ baseUrl: result.baseUrl })
      setModelList({ kind: target, baseUrl: result.baseUrl || draft.baseUrl.trim(), models, state: models.length ? 'success' : 'empty' })
    } catch (caught) {
      if (controller.signal.aborted || run !== modelsRun.current || isAbort(caught)) return
      const failure = caught as { status?: number; code?: string } | null
      const status = failure?.status
      setModelsError(failure?.code === 'AI_UPSTREAM_AUTH' ? '服务商拒绝了此 API Key，请检查凭据和模型访问权限。' : status === 401 || status === 403 ? '服务端无法使用此凭据读取模型列表，请检查 API Key 和权限。' : status === 404 ? '当前服务端未提供模型列表接口。' : '获取模型列表失败，请检查地址和凭据后重试。')
    } finally {
      if (run === modelsRun.current) setModelsLoading(false)
    }
  }

  const modelControl = (label: string, value: string, placeholder: string, onChange: (value: string) => void, manual: boolean, setManual: (manual: boolean) => void) => {
    const availableModels = modelList?.kind === target && modelList.baseUrl === draft?.baseUrl.trim() ? modelList.models : []
    const currentInList = availableModels.includes(value)
    const manualValue = '__manual_entry__'
    if (!availableModels.length || manual) return <div className="ai-provider-manual-model">
      <input type="text" aria-label={label} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} autoComplete="off" spellCheck={false} disabled={pending} required={label !== 'Responses 模型（可选）'} />
      {availableModels.length > 0 && <button type="button" className="ai-provider-model-back" onClick={() => setManual(false)} disabled={pending}>从列表选择</button>}
    </div>
    return <Select
      label={label}
      value={value}
      onValueChange={next => next === manualValue ? setManual(true) : (setManual(false), onChange(next))}
      options={[
        ...(label === 'Responses 模型（可选）' ? [{ value: '', label: '不启用' }] : !value ? [{ value: '', label: '选择服务商模型' }] : []),
        ...(!currentInList && value ? [{ value, label: `当前手动值 · ${value}` }] : []),
        ...availableModels.map(model => ({ value: model, label: model })),
        { value: manualValue, label: '手动输入…' },
      ]}
      disabled={pending}
    />
  }

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (pending || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    event.preventDefault()
    const next: AiProviderKind = target === 'chat' ? 'image' : 'chat'
    selectTarget(next)
    tabRefs.current[next]?.focus()
  }

  const validate = (): string | null => {
    if (!draft || !entry) return '配置尚未载入，请稍后重试。'
    const urlError = baseUrlError(draft.baseUrl)
    if (urlError) return urlError
    if (!draft.model.trim()) return target === 'chat' ? '请填写默认对话模型。' : '请填写默认生图模型。'
    if (!keepSavedKey && !draft.apiKey.trim()) {
      return entry.source === 'workspace'
        ? '服务商地址已更改，请填写该地址对应的 API Key。'
        : '首次保存页面配置时，请填写 API Key。'
    }
    return null
  }

  const save = async () => {
    if (pending || !draft || !entry) return
    modelsRun.current++
    modelsController.current?.abort()
    modelsController.current = null
    setModelsLoading(false)
    setModelList(null)
    setModelsError(null)
    const invalid = validate()
    if (invalid) {
      blankKey()
      setNotice(null)
      setError(invalid)
      return
    }

    const apiKey = draft.apiKey.trim()
    const input: AiProviderInput = {
      baseUrl: draft.baseUrl.trim(),
      model: draft.model.trim(),
      ...(apiKey ? { apiKey } : {}),
      ...(target === 'chat'
        ? { responsesModel: draft.responsesModel.trim() }
        : { imageEditEnabled: draft.imageEditEnabled }),
    }

    setPending(true)
    setNotice(null)
    setError(null)
    setConfirmReset(false)
    try {
      const next = await api.saveAiProviderSettings(token, target, input)
      applySettings(next)
      setNotice(target === 'chat' ? '对话服务商配置已保存。' : '生图服务商配置已保存。')
      onChanged()
    } catch (caught) {
      blankKey()
      setError(describeError(caught))
    } finally {
      setPending(false)
    }
  }

  const reset = async () => {
    if (pending) return
    modelsRun.current++
    modelsController.current?.abort()
    modelsController.current = null
    setModelsLoading(false)
    setModelList(null)
    setModelsError(null)
    setPending(true)
    setNotice(null)
    setError(null)
    try {
      const next = await api.resetAiProviderSettings(token, target)
      applySettings(next)
      setConfirmReset(false)
      setNotice('已恢复部署配置。')
      onChanged()
    } catch (caught) {
      blankKey()
      setConfirmReset(false)
      setError(describeError(caught))
    } finally {
      setPending(false)
    }
  }

  const keyHint = keepSavedKey
    ? '留空即可继续使用已保存的 Key；填写新值会覆盖它。Key 只保存在服务器，保存后不会再显示。'
    : entry?.source === 'workspace'
      ? '地址已更改，请填写该地址对应的 API Key。Key 只保存在服务器，保存后不会再显示。'
      : '首次保存页面配置时必须填写 API Key。Key 只保存在服务器，保存后不会再显示。'

  return <div className="ai-provider" aria-busy={loading || pending}>
    <p className="ai-provider-intro">改动将应用到当前工作区。</p>

    {loading && <p className="ai-provider-state" role="status">正在读取服务商配置…</p>}

    {!loading && loadError && <div className="ai-provider-state">
      <p role="alert">{loadError}</p>
      <button type="button" className="secondary-btn" onClick={() => void load()}>重试</button>
    </div>}

    {!loading && !loadError && settings && !settings.writable && <p className="ai-provider-locked" role="status">当前部署不允许在页面中修改服务商配置；如需调整，请修改部署配置。</p>}

    {!loading && !loadError && settings?.writable && draft && entry && <>
      <div className="ai-provider-tabs" role="tablist" aria-label="服务商类型" onKeyDown={onTabKeyDown}>
        {TABS.map(tab => <button
          key={tab.kind}
          ref={node => { tabRefs.current[tab.kind] = node }}
          type="button"
          role="tab"
          id={tabId(tab.kind)}
          className="ai-provider-tab"
          aria-selected={target === tab.kind}
          aria-controls={panelId}
          tabIndex={target === tab.kind ? 0 : -1}
          disabled={pending}
          onClick={() => selectTarget(tab.kind)}
        >{tab.label}</button>)}
      </div>

      {notice && <p className="ai-provider-notice" role="status">{notice}</p>}
      {error && <p className="ai-provider-error" role="alert">{error}</p>}

      <div id={panelId} className="ai-provider-panel" role="tabpanel" aria-labelledby={tabId(target)} aria-busy={pending}>
        <div className="ai-provider-heading">
          <h4>{target === 'chat' ? '对话服务商' : '生图服务商'}</h4>
          {entry.hasKey && <span className="ai-provider-badge">已配置</span>}
        </div>
        <p className="ai-provider-meta">{sourceLabel(entry)}</p>

        <div className="ai-provider-credentials">
        <label className="dialog-field">
          <span>服务商地址</span>
          <input
            type="url"
            inputMode="url"
            value={draft.baseUrl}
            onChange={event => patchDraft({ baseUrl: event.target.value })}
            placeholder="https://api.openai.com/v1"
            autoComplete="off"
            spellCheck={false}
            disabled={pending}
            required
          />
        </label>
        <label className="dialog-field">
          <span>API Key</span>
          <input type="password" value={draft.apiKey} onChange={event => patchDraft({ apiKey: event.target.value })} placeholder={keepSavedKey ? '留空保留已保存的 Key' : '输入 API Key'} autoComplete="new-password" spellCheck={false} disabled={pending} aria-required={!keepSavedKey} />
        </label>
        </div>
        <p className="ai-provider-hint">服务器会直接访问这个地址，请使用可公开访问的 HTTPS 地址。地址中不能包含账号、密码、查询参数或片段。</p>

        <div className="ai-provider-model-actions">
          <button type="button" className="secondary-btn" onClick={() => void fetchModels()} disabled={pending || modelsLoading}>{modelsLoading ? '获取中…' : '获取模型'}</button>
          {modelsError && <span className="ai-provider-model-error" role="alert">{modelsError}</span>}
          {modelList?.kind === target && modelList.baseUrl === draft.baseUrl.trim() && !modelsError && <span className="ai-provider-model-state" role="status">{modelList.state === 'empty' ? '服务商未返回可用模型。' : `已获取 ${modelList.models.length} 个模型。`}</span>}
        </div>
        <div className="dialog-field">
          <span>{target === 'chat' ? '默认对话模型' : '默认生图模型'}</span>
          <div className="ai-provider-model-field">{modelControl(target === 'chat' ? '默认对话模型' : '默认生图模型', draft.model, target === 'chat' ? '例如 gpt-5.1' : '例如 gpt-image-1', value => patchDraft({ model: value }), manualMode[target].model, manual => setManualMode(previous => ({ ...previous, [target]: { ...previous[target], model: manual } })))}</div>
        </div>

        {target === 'chat' && <>
          <div className="dialog-field">
            <span>Responses 模型（可选）</span>
            <div className="ai-provider-model-field">{modelControl('Responses 模型（可选）', draft.responsesModel, '留空则不启用', value => patchDraft({ responsesModel: value }), manualMode[target].responses, manual => setManualMode(previous => ({ ...previous, [target]: { ...previous[target], responses: manual } })))}</div>
          </div>
          <p className="ai-provider-hint">填写后，联网搜索与文件工具会走 Responses 接口；留空则保持关闭。</p>
        </>}

        <p className="ai-provider-hint">{keyHint}</p>

        {target === 'image' && <label className="ai-provider-check">
          <input
            type="checkbox"
            checked={draft.imageEditEnabled}
            onChange={event => patchDraft({ imageEditEnabled: event.target.checked })}
            disabled={pending}
          />
          <span>允许编辑已有图片</span>
        </label>}
        {target === 'image' && <p className="ai-provider-hint">开启后，生图服务商还会接收图片编辑请求。</p>}

        <div className="ai-provider-actions">
          <button type="button" className="primary-btn" onClick={() => void save()} disabled={pending}>{pending ? '保存中…' : '保存配置'}</button>
          {entry.source === 'workspace' && <button type="button" className="secondary-btn" onClick={() => setConfirmReset(true)} disabled={pending}><RotateCcw size={14} aria-hidden="true" />恢复部署配置</button>}
        </div>

        {confirmReset && entry.source === 'workspace' && <div className="ai-provider-confirm" role="group" aria-label="确认恢复部署配置">
          <p>确定删除页面保存的{target === 'chat' ? '对话' : '生图'}服务商配置，并恢复部署配置吗？删除后无法撤销。</p>
          <div className="ai-provider-confirm-actions">
            <button type="button" className="danger-btn" onClick={() => void reset()} disabled={pending}>{pending ? '恢复中…' : '确认恢复'}</button>
            <button type="button" className="secondary-btn" onClick={() => setConfirmReset(false)} disabled={pending}>取消</button>
          </div>
        </div>}
      </div>
    </>}
  </div>
}
