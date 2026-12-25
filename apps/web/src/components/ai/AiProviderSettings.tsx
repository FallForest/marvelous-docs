import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, Copy, Eye, EyeOff, Image as ImageIcon, MessageSquare, PlugZap, RefreshCw, RotateCcw, Search } from 'lucide-react'
import { api } from '../../lib/endpoints'
import { filterProviderModels, hostOfUrl, sortProviderModels } from '../../lib/ai/provider-models'
import type { AiProviderEntry, AiProviderInput, AiProviderKind, AiProviderSettings as AiProviderSettingsData, AiServiceState } from '../../lib/ai/types'
import ArtIcon from '../ui/ArtIcon'

/**
 * Admin-only workspace provider settings.
 *
 * Edits `chat` and `image` independently while keeping both surfaces' drafts
 * and discovered model lists alive across tab switches. The server never
 * returns raw credentials, so `apiKey` is a write-only local draft that stays
 * intact across validation or network errors and clears only after a save or
 * reset succeeds.
 */

type Props = {
  token: string
  /** Optional live service capabilities for the compact status strip. */
  service?: AiServiceState
  onRefreshService?: () => void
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

type ModelListEntry = {
  baseUrl: string
  models: string[]
  state: 'success' | 'empty'
}

type CheckResult =
  | { kind: 'success'; model: string; latencyMs: number }
  | { kind: 'error'; message: string }

const TABS: ReadonlyArray<{ kind: AiProviderKind; label: string; art: 'comment' | 'ai-create-image' }> = [
  { kind: 'chat', label: '对话模型', art: 'comment' },
  { kind: 'image', label: '生图模型', art: 'ai-create-image' },
]

const OPENAI_DEFAULT_URL = 'https://api.openai.com/v1'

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

function describeCheckError(error: unknown, target: AiProviderKind): string {
  const e = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown; name?: unknown } | null
  const status = typeof e?.status === 'number' ? e.status : typeof e?.statusCode === 'number' ? e.statusCode : undefined
  const code = typeof e?.code === 'string' ? e.code.toUpperCase() : ''
  const name = typeof e?.name === 'string' ? e.name : ''
  if (code.includes('TIMEOUT') || name === 'TimeoutError' || status === 408 || status === 504) {
    return '连接超时：请检查服务商地址与网络连通性。'
  }
  if (code === 'AI_UPSTREAM_AUTH' || status === 401 || status === 403) {
    return '上游鉴权失败：请核对 API Key 是否正确及模型权限。'
  }
  if (code === 'AI_MODEL_NOT_LISTED') {
    return '模型列表中未找到当前图片模型，请核对模型 ID。'
  }
  if (code === 'AI_MODEL_NOT_ALLOWED') {
    return '当前模型不在允许清单中，请调整模型名称。'
  }
  if (status === 429) return '上游请求频率受限（429），请稍后再试。'
  if (status === 503) return '服务商尚未配置完成，请先保存有效配置。'
  if (typeof status === 'number' && status >= 500) return '上游服务暂时异常，请稍后重试。'
  return target === 'chat' ? '对话模型测试失败，请检查配置后重试。' : '生图模型测试失败，请检查配置后重试。'
}

/** A fresh form always starts with an empty Key field. */
function draftsFrom(settings: AiProviderSettingsData): Drafts {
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

function baseUrlError(value: string): string | null {
  const text = value.trim()
  if (!text) return '请填写服务商地址。'
  if (text.length > 2000) return '服务商地址过长。'
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:') return '请使用 HTTPS 服务商地址（例如 https://api.example.com/v1）。'
    if (!url.hostname) return '服务商地址缺少主机名。'
    if (url.username || url.password) return '服务商地址不能包含账号或密码。'
    if (url.search || url.hash) return '服务商地址不能包含查询参数或片段。'
  } catch {
    return '请填写完整的服务商地址，例如 https://api.example.com/v1。'
  }
  return null
}

function sourceTag(entry: AiProviderEntry): string {
  if (entry.source === 'workspace') return '工作区'
  if (entry.source === 'environment') return '部署默认'
  return '未配置'
}

function isDraftDirty(kind: AiProviderKind, entry: AiProviderEntry, draft: Draft): boolean {
  if (draft.apiKey.trim().length > 0) return true
  if (draft.baseUrl.trim() !== entry.baseUrl.trim()) return true
  if (draft.model.trim() !== entry.model.trim()) return true
  if (kind === 'chat') {
    const savedResponses = entry.source === 'workspace' ? (entry.responsesModel ?? '') : ''
    if (draft.responsesModel.trim() !== savedResponses.trim()) return true
  } else {
    const savedEdit = entry.source === 'workspace' && entry.imageEditEnabled === true
    if (draft.imageEditEnabled !== savedEdit) return true
  }
  return false
}

export default function AiProviderSettings({ token, service, onRefreshService, onChanged }: Props) {
  const baseId = useId()
  const panelId = `${baseId}-panel`
  const tabId = (kind: AiProviderKind) => `${baseId}-${kind}-tab`
  const tabRefs = useRef<Record<AiProviderKind, HTMLButtonElement | null>>({ chat: null, image: null })

  const [settings, setSettings] = useState<AiProviderSettingsData | null>(null)
  const [drafts, setDrafts] = useState<Drafts | null>(null)
  const [target, setTarget] = useState<AiProviderKind>('chat')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showKey, setShowKey] = useState<Record<AiProviderKind, boolean>>({ chat: false, image: false })

  const [modelLists, setModelLists] = useState<Record<AiProviderKind, ModelListEntry | null>>({ chat: null, image: null })
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState<Record<AiProviderKind, string | null>>({ chat: null, image: null })
  const [modelPickerOpen, setModelPickerOpen] = useState<Record<AiProviderKind, boolean>>({ chat: false, image: false })
  const [modelFilter, setModelFilter] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)

  const [checkPending, setCheckPending] = useState(false)
  const [checkResults, setCheckResults] = useState<Record<AiProviderKind, CheckResult | null>>({ chat: null, image: null })

  const modelsController = useRef<AbortController | null>(null)
  const checkController = useRef<AbortController | null>(null)
  const modelsRun = useRef(0)

  useEffect(() => () => {
    modelsRun.current++
    modelsController.current?.abort()
    checkController.current?.abort()
  }, [])

  const applySettings = useCallback((next: AiProviderSettingsData) => {
    setSettings(next)
    setDrafts(draftsFrom(next))
    setAdvancedOpen(Boolean(next.chat.source === 'workspace' && next.chat.responsesModel))
  }, [])

  const load = useCallback(async (signal?: AbortSignal) => {
    modelsRun.current++
    modelsController.current?.abort()
    modelsController.current = null
    setModelsLoading(false)
    setModelLists({ chat: null, image: null })
    setModelsError({ chat: null, image: null })
    setCheckResults({ chat: null, image: null })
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
  const siblingKind: AiProviderKind = target === 'chat' ? 'image' : 'chat'
  const siblingBaseUrl = drafts?.[siblingKind]?.baseUrl.trim() ?? ''

  const sameWorkspaceUrl = Boolean(
    entry && draft && entry.source === 'workspace' && draft.baseUrl.trim() === entry.baseUrl.trim(),
  )
  // A blank Key is only a "keep the saved one" instruction when the workspace
  // already owns this exact URL; a first override or a changed URL needs a key.
  const keepSavedKey = Boolean(sameWorkspaceUrl && entry?.hasKey)
  const dirty = Boolean(entry && draft && isDraftDirty(target, entry, draft))

  const activeModelList = useMemo(() => {
    const list = modelLists[target]
    if (!list || !draft) return null
    return list.baseUrl === draft.baseUrl.trim() ? list : null
  }, [draft, modelLists, target])

  const filteredModels = useMemo(
    () => (activeModelList ? filterProviderModels(activeModelList.models, modelFilter) : []),
    [activeModelList, modelFilter],
  )

  const patchDraft = (patch: Partial<Draft>, options?: { keepModels?: boolean }) => {
    if (!options?.keepModels && ('baseUrl' in patch || 'apiKey' in patch)) {
      modelsRun.current++
      modelsController.current?.abort()
      modelsController.current = null
      setModelsLoading(false)
      setModelLists(previous => ({ ...previous, [target]: null }))
      setModelsError(previous => ({ ...previous, [target]: null }))
    }
    setDrafts(previous => previous
      ? { ...previous, [target]: { ...previous[target], ...patch } }
      : previous)
    setCheckResults(previous => ({ ...previous, [target]: null }))
    setNotice(null)
    setError(null)
  }

  const selectTarget = (next: AiProviderKind) => {
    if (next === target) return
    setTarget(next)
    setModelFilter('')
    setConfirmReset(false)
    setNotice(null)
    setError(null)
  }

  const copySiblingUrl = () => {
    if (!siblingBaseUrl) return
    patchDraft({ baseUrl: siblingBaseUrl })
  }

  const fetchModels = async () => {
    if (!draft || !entry || modelsLoading) return
    const urlError = baseUrlError(draft.baseUrl)
    if (urlError) {
      setModelsError(previous => ({ ...previous, [target]: urlError }))
      return
    }
    const usingSavedKey = draft.baseUrl.trim() === entry.baseUrl.trim() && entry.source === 'workspace' && entry.hasKey && !draft.apiKey.trim()
    if (!usingSavedKey && !draft.apiKey.trim()) {
      setModelsError(previous => ({ ...previous, [target]: '请先填写 API Key，或使用已保存配置的地址。' }))
      return
    }
    modelsController.current?.abort()
    const controller = new AbortController()
    modelsController.current = controller
    const run = ++modelsRun.current
    const requestTarget = target
    setModelsLoading(true)
    setModelsError(previous => ({ ...previous, [requestTarget]: null }))
    try {
      const result = await api.aiProviderModels(token, requestTarget, {
        baseUrl: draft.baseUrl.trim(),
        ...(!usingSavedKey ? { apiKey: draft.apiKey } : {}),
      }, controller.signal)
      if (controller.signal.aborted || run !== modelsRun.current) return
      const sorted = sortProviderModels(Array.isArray(result.models) ? result.models : [], requestTarget)
      const resolvedBaseUrl = result.baseUrl || draft.baseUrl.trim()
      setDrafts(previous => {
        if (!previous) return previous
        const current = previous[requestTarget]
        const nextModel = !current.model.trim() && sorted.length > 0 ? sorted[0]! : current.model
        return {
          ...previous,
          [requestTarget]: {
            ...current,
            baseUrl: resolvedBaseUrl,
            model: nextModel,
          },
        }
      })
      setModelLists(previous => ({
        ...previous,
        [requestTarget]: { baseUrl: resolvedBaseUrl, models: sorted, state: sorted.length ? 'success' : 'empty' },
      }))
      setModelPickerOpen(previous => ({ ...previous, [requestTarget]: sorted.length > 0 }))
      setModelFilter('')
    } catch (caught) {
      if (controller.signal.aborted || run !== modelsRun.current || isAbort(caught)) return
      const failure = caught as { status?: number; code?: string } | null
      const status = failure?.status
      const msg = failure?.code === 'AI_UPSTREAM_AUTH'
        ? '服务商拒绝了此 API Key，请检查凭据和权限。'
        : status === 401 || status === 403
          ? '服务端无法使用此凭据读取模型列表，请检查 API Key。'
          : status === 404
            ? '当前服务端未提供模型列表接口。'
            : '获取模型列表失败，请检查地址和凭据后重试。'
      setModelsError(previous => ({ ...previous, [requestTarget]: msg }))
    } finally {
      if (run === modelsRun.current) setModelsLoading(false)
    }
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
    if (!draft.model.trim()) return target === 'chat' ? '请填写或选择默认对话模型。' : '请填写或选择默认生图模型。'
    if (!keepSavedKey && !draft.apiKey.trim()) {
      return entry.source === 'workspace'
        ? '服务商地址已更改，请填写该地址对应的 API Key。'
        : '首次保存工作区配置时，请填写 API Key。'
    }
    return null
  }

  const save = async () => {
    if (pending || !draft || !entry) return
    const invalid = validate()
    if (invalid) {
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
      setSettings(next)
      // Update only the saved tab's draft (clearing its write-only key), leaving
      // any unsaved work on the sibling tab untouched.
      setDrafts(previous => {
        const fresh = draftsFrom(next)
        if (!previous) return fresh
        return { ...previous, [target]: fresh[target] }
      })
      setShowKey(previous => ({ ...previous, [target]: false }))
      setModelPickerOpen(previous => ({ ...previous, [target]: false }))
      setCheckResults(previous => ({ ...previous, [target]: null }))
      setNotice(target === 'chat' ? '对话服务商配置已保存，可点击「测试连接」验证。' : '生图服务商配置已保存，可点击「测试连接」验证。')
      onChanged()
    } catch (caught) {
      setError(describeError(caught))
    } finally {
      setPending(false)
    }
  }

  const runCheck = async () => {
    if (checkPending || !entry || entry.source === 'none' || !entry.hasKey || dirty) return
    checkController.current?.abort()
    const controller = new AbortController()
    checkController.current = controller
    const checkTarget = target
    const model = entry.model || undefined
    setCheckPending(true)
    setCheckResults(previous => ({ ...previous, [checkTarget]: null }))
    try {
      const res = await api.aiCheck(token, checkTarget, model, controller.signal)
      if (controller.signal.aborted) return
      setCheckResults(previous => ({
        ...previous,
        [checkTarget]: {
          kind: 'success',
          model: res.model || model || '默认模型',
          latencyMs: res.latencyMs,
        },
      }))
    } catch (caught) {
      if (controller.signal.aborted || isAbort(caught)) return
      setCheckResults(previous => ({
        ...previous,
        [checkTarget]: {
          kind: 'error',
          message: describeCheckError(caught, checkTarget),
        },
      }))
    } finally {
      if (checkController.current === controller) setCheckPending(false)
    }
  }

  const reset = async () => {
    if (pending) return
    modelsRun.current++
    modelsController.current?.abort()
    modelsController.current = null
    setModelsLoading(false)
    setModelLists(previous => ({ ...previous, [target]: null }))
    setModelsError(previous => ({ ...previous, [target]: null }))
    setPending(true)
    setNotice(null)
    setError(null)
    try {
      const next = await api.resetAiProviderSettings(token, target)
      setSettings(next)
      setDrafts(previous => {
        const fresh = draftsFrom(next)
        if (!previous) return fresh
        return { ...previous, [target]: fresh[target] }
      })
      setShowKey(previous => ({ ...previous, [target]: false }))
      setCheckResults(previous => ({ ...previous, [target]: null }))
      setConfirmReset(false)
      setNotice('已恢复部署默认配置。')
      onChanged()
    } catch (caught) {
      setConfirmReset(false)
      setError(describeError(caught))
    } finally {
      setPending(false)
    }
  }

  const activeCheck = checkResults[target]
  const canTest = Boolean(entry && entry.source !== 'none' && entry.hasKey && !dirty && !pending && !checkPending)
  const canCopySibling = Boolean(siblingBaseUrl && draft && siblingBaseUrl !== draft.baseUrl.trim())

  return <div className="ai-provider" aria-busy={loading || pending}>
    {loading && <p className="ai-provider-state" role="status">正在读取服务商配置…</p>}

    {!loading && loadError && <div className="ai-provider-state">
      <p role="alert">{loadError}</p>
      <button type="button" className="secondary-btn" onClick={() => void load()}>重试</button>
    </div>}

    {!loading && !loadError && settings && !settings.writable && <p className="ai-provider-locked" role="status">当前部署未开启页面修改服务商配置；请在服务端环境变量中调整。</p>}

    {!loading && !loadError && settings?.writable && draft && entry && <>
      <div className="ai-provider-tabs" role="tablist" aria-label="服务商类型" onKeyDown={onTabKeyDown}>
        {TABS.map(tab => {
          const tabEntry = settings[tab.kind]
          const tabDraft = drafts?.[tab.kind]
          const tabReady = tabEntry.source !== 'none' && tabEntry.hasKey
          const tabDirty = Boolean(tabDraft && isDraftDirty(tab.kind, tabEntry, tabDraft))
          const host = hostOfUrl(tabEntry.baseUrl)
          return <button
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
          >
            <span className="ai-provider-tab-top">
              <span className="ai-provider-tab-title">
                <ArtIcon name={tab.art} fallback={tab.kind === 'chat' ? <MessageSquare size={15} /> : <ImageIcon size={15} />} />
                <span>{tab.label}</span>
              </span>
              <span className={'ai-provider-pill' + (tabReady ? ' is-ready' : '')}>
                {tabDirty ? '未保存' : sourceTag(tabEntry)}
              </span>
            </span>
            <span className="ai-provider-tab-sub">
              {tabEntry.model ? tabEntry.model : '尚未配置模型'}
              {host ? ` · ${host}` : ''}
            </span>
          </button>
        })}
      </div>

      {notice && <p className="ai-provider-notice" role="status">{notice}</p>}
      {error && <p className="ai-provider-error" role="alert">{error}</p>}

      <div id={panelId} className="ai-provider-panel" role="tabpanel" aria-labelledby={tabId(target)} aria-busy={pending}>
        <div className="ai-provider-field">
          <div className="ai-provider-field-head">
            <label htmlFor={`${baseId}-url`}>服务商地址（OpenAI 兼容 HTTPS）</label>
            <div className="ai-provider-field-tools">
              {canCopySibling && <button type="button" className="ai-provider-chip-btn" onClick={copySiblingUrl} disabled={pending}>
                <Copy size={12} aria-hidden="true" />
                <span>{target === 'image' ? '复用对话地址' : '复用生图地址'}</span>
              </button>}
              {!draft.baseUrl.trim() && <button type="button" className="ai-provider-chip-btn" onClick={() => patchDraft({ baseUrl: OPENAI_DEFAULT_URL })} disabled={pending}>
                <span>OpenAI 官方</span>
              </button>}
            </div>
          </div>
          <input
            id={`${baseId}-url`}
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
        </div>

        <div className="ai-provider-field">
          <div className="ai-provider-field-head">
            <label htmlFor={`${baseId}-key`}>API Key</label>
            <span className={'ai-provider-key-state' + (keepSavedKey ? ' is-saved' : '')}>
              {keepSavedKey ? '已保存 · 留空保留' : '需填写 · 仅服务端加密保存'}
            </span>
          </div>
          <div className="ai-provider-secret">
            <input
              id={`${baseId}-key`}
              type={showKey[target] ? 'text' : 'password'}
              value={draft.apiKey}
              onChange={event => patchDraft({ apiKey: event.target.value })}
              placeholder={keepSavedKey ? '留空继续使用已保存的 Key，填写新值将覆盖' : '粘贴 sk-... 密钥'}
              autoComplete="new-password"
              spellCheck={false}
              disabled={pending}
              aria-required={!keepSavedKey}
            />
            <button
              type="button"
              className="ai-provider-secret-toggle"
              aria-label={showKey[target] ? '隐藏 API Key' : '显示 API Key'}
              title={showKey[target] ? '隐藏 API Key' : '显示 API Key'}
              onClick={() => setShowKey(previous => ({ ...previous, [target]: !previous[target] }))}
              disabled={pending}
            >
              {showKey[target] ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
            </button>
          </div>
        </div>

        <div className="ai-provider-field">
          <div className="ai-provider-field-head">
            <label htmlFor={`${baseId}-model`}>{target === 'chat' ? '默认对话模型' : '默认生图模型'}</label>
            <div className="ai-provider-field-tools">
              {activeModelList && activeModelList.models.length > 0 && <button
                type="button"
                className="ai-provider-chip-btn"
                onClick={() => setModelPickerOpen(previous => ({ ...previous, [target]: !previous[target] }))}
                disabled={pending}
              >
                <span>{modelPickerOpen[target] ? '收起列表' : `从 ${activeModelList.models.length} 个模型中选`}</span>
              </button>}
              <button
                type="button"
                className="ai-provider-chip-btn is-accent"
                onClick={() => void fetchModels()}
                disabled={pending || modelsLoading}
              >
                <RefreshCw size={12} className={modelsLoading ? 'is-spinning' : undefined} aria-hidden="true" />
                <span>{modelsLoading ? '获取中…' : '获取模型'}</span>
              </button>
            </div>
          </div>
          <input
            id={`${baseId}-model`}
            type="text"
            value={draft.model}
            onChange={event => patchDraft({ model: event.target.value }, { keepModels: true })}
            placeholder={target === 'chat' ? '可直接输入或点击右上角「获取模型」，例如 gpt-5.1' : '可直接输入或点击右上角「获取模型」，例如 gpt-image-1'}
            autoComplete="off"
            spellCheck={false}
            disabled={pending}
            required
          />
          {modelsError[target] && <p className="ai-provider-model-error" role="alert">{modelsError[target]}</p>}
          {activeModelList && !modelsError[target] && activeModelList.state === 'empty' && (
            <p className="ai-provider-hint" role="status">服务商未返回可用模型，请直接手动输入模型名称。</p>
          )}
          {activeModelList && activeModelList.models.length > 0 && modelPickerOpen[target] && <div className="ai-provider-model-picker" role="region" aria-label="可用模型列表">
            <div className="ai-provider-model-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="text"
                value={modelFilter}
                onChange={event => setModelFilter(event.target.value)}
                placeholder={`筛选 ${activeModelList.models.length} 个模型…`}
                aria-label="筛选模型"
                autoComplete="off"
                spellCheck={false}
              />
              <span className="ai-provider-model-count">{filteredModels.length}</span>
            </div>
            <div className="ai-provider-model-list" role="listbox" aria-label="模型候选">
              {filteredModels.length === 0
                ? <p className="ai-provider-model-empty">没有匹配的模型，可直接在上方的输入框手动填写。</p>
                : filteredModels.map(model => {
                  const selected = draft.model.trim() === model
                  return <button
                    key={model}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={'ai-provider-model-option' + (selected ? ' is-selected' : '')}
                    onClick={() => {
                      patchDraft({ model }, { keepModels: true })
                      setModelPickerOpen(previous => ({ ...previous, [target]: false }))
                    }}
                  >
                    <span>{model}</span>
                    {selected && <Check size={14} aria-hidden="true" />}
                  </button>
                })}
            </div>
          </div>}
        </div>

        {target === 'chat' && <details
          className="ai-provider-advanced"
          open={advancedOpen}
          onToggle={event => setAdvancedOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>
            <span>高级选项 · 联网与文件工具模型</span>
            <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <div className="ai-provider-advanced-body">
            <label className="dialog-field">
              <span>Responses 模型（可选）</span>
              <input
                type="text"
                value={draft.responsesModel}
                onChange={event => patchDraft({ responsesModel: event.target.value }, { keepModels: true })}
                placeholder="留空则不启用，例如 gpt-5.1"
                autoComplete="off"
                spellCheck={false}
                disabled={pending}
              />
            </label>
            <p className="ai-provider-hint">填写后，联网搜索与文件检索将通过该模型走 Responses 接口。</p>
          </div>
        </details>}

        {target === 'image' && <label className="ai-provider-check">
          <input
            type="checkbox"
            checked={draft.imageEditEnabled}
            onChange={event => patchDraft({ imageEditEnabled: event.target.checked }, { keepModels: true })}
            disabled={pending}
          />
          <span><b>允许编辑已有图片</b><small>开启后支持对已有插图进行局部蒙版重绘与修改。</small></span>
        </label>}

        <div className="ai-provider-actions">
          <button type="button" className="primary-btn" onClick={() => void save()} disabled={pending}>
            {pending ? '保存中…' : '保存配置'}
          </button>
          <button
            type="button"
            className="secondary-btn"
            onClick={() => void runCheck()}
            disabled={!canTest}
            title={dirty ? '请先保存当前修改后再测试连接' : entry.source === 'none' || !entry.hasKey ? '请先保存有效配置后再测试' : undefined}
          >
            <PlugZap size={14} aria-hidden="true" />
            <span>{checkPending ? '测试中…' : '测试连接'}</span>
          </button>
          {entry.source === 'workspace' && <button
            type="button"
            className="ai-provider-reset-btn"
            onClick={() => setConfirmReset(true)}
            disabled={pending}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>恢复部署默认</span>
          </button>}
        </div>

        {activeCheck?.kind === 'success' && <p className="ai-provider-notice" role="status">
          {`${target === 'chat' ? '对话连接正常' : '生图模型可用'} · ${activeCheck.model} · ${Math.max(0, Math.round(activeCheck.latencyMs))} ms`}
        </p>}
        {activeCheck?.kind === 'error' && <p className="ai-provider-error" role="alert">{activeCheck.message}</p>}

        {confirmReset && entry.source === 'workspace' && <div className="ai-provider-confirm" role="group" aria-label="确认恢复部署配置">
          <p>确定删除工作区保存的{target === 'chat' ? '对话' : '生图'}服务商配置，并恢复部署默认配置吗？</p>
          <div className="ai-provider-confirm-actions">
            <button type="button" className="danger-btn" onClick={() => void reset()} disabled={pending}>{pending ? '恢复中…' : '确认恢复'}</button>
            <button type="button" className="secondary-btn" onClick={() => setConfirmReset(false)} disabled={pending}>取消</button>
          </div>
        </div>}

        {service && (service.checked || service.error) && <div className="ai-provider-capabilities">
          <span>能力状态：</span>
          <span>编辑图片 {service.imageEditAvailable ? '可用' : '关闭'}</span>
          <span>·</span>
          <span>搜索与附件 {service.toolsAvailable ? '可用' : '关闭'}</span>
          {onRefreshService && <button
            type="button"
            className="ai-provider-chip-btn"
            disabled={service.loading}
            onClick={onRefreshService}
          >
            {service.loading ? '刷新中…' : '刷新'}
          </button>}
        </div>}
      </div>
    </>}
  </div>
}
