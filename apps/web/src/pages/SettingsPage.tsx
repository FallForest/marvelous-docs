import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, FileText, LogOut, Settings2, ShieldCheck, SlidersHorizontal, Sparkles, UserRound, X } from 'lucide-react'
import AiConnectionCheck from '../components/ai/AiConnectionCheck'
import AiPersonalizationPanel from '../components/ai/AiPersonalizationPanel'
import AiProviderSettings from '../components/ai/AiProviderSettings'
import ManagedChatShares from '../components/ai/ManagedChatShares'
import { ThemeChoices } from '../components/layout/ThemeMenu'
import ArtIcon from '../components/ui/ArtIcon'
import Select from '../components/ui/Select'
import { createFocusReturn } from '../lib/focus'
import type { AiServiceState } from '../lib/ai/types'
import type { SettingsPreferences, SettingsSection } from '../lib/settings-preferences'
import type { User } from '../lib/types'

type Props = {
  initialSection: SettingsSection
  narrow: boolean
  user: User
  token: string
  themeId: string
  onThemeChange: (id: string) => void
  preferences: SettingsPreferences
  onPreferencesChange: (patch: Partial<SettingsPreferences>) => void
  service: AiServiceState
  onRefreshService: () => void
  onClose: () => void
  onOpenAdmin: () => void
  onOpenArchivedChats: () => void
  onOpenHelp: () => void
  onLogout: () => void
}

const SECTIONS = [
  { id: 'general', label: '通用', icon: Settings2, art: 'settings-sliders' },
  { id: 'models', label: '模型设置', icon: SlidersHorizontal, art: 'system-update' },
  { id: 'personalization', label: 'AI 个性化', icon: Sparkles, art: 'brand-spark' },
  { id: 'documents', label: '文档与导出', icon: FileText, art: 'document' },
  { id: 'account', label: '账号与数据', icon: UserRound, art: 'members' },
] as const

const LAYOUTS = [
  { value: 'contextual', label: '按入口选择' },
  { value: 'page', label: '总是全页' },
  { value: 'dock', label: '宽屏优先停靠' },
  { value: 'modal', label: '总是弹窗' },
]
const IMAGE_SIZES = [
  { value: '', label: '由模型决定' },
  { value: '1024x1024', label: '方图 1:1' },
  { value: '1024x1536', label: '竖图 2:3' },
  { value: '1536x1024', label: '横图 3:2' },
]
const EXPORTS = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'html', label: 'HTML' },
  { value: 'pdf', label: 'PDF' },
  { value: 'json', label: 'JSON' },
]

export default function SettingsPage(props: Props) {
  const { narrow, user, token, themeId, preferences, service, onClose, onPreferencesChange } = props
  const [section, setSection] = useState<SettingsSection | null>(() => narrow && props.initialSection === 'general' ? null : props.initialSection)
  const [providerOpen, setProviderOpen] = useState(false)
  const [checkKey, setCheckKey] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const detail = useRef<HTMLDivElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const sectionTitle = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  const detailId = useId()
  const providerPanelId = useId()
  const active = section ?? 'general'
  const titleText = SECTIONS.find(item => item.id === active)?.label

  useLayoutEffect(() => {
    const node = dialog.current
    if (!node) return
    const focus = createFocusReturn()
    focus.record()
    node.showModal()
    title.current?.focus({ preventScroll: true })
    return () => {
      if (node.open) node.close()
      focus.restore({ overlay: node })
    }
  }, [])

  useLayoutEffect(() => {
    if (detail.current) detail.current.scrollTop = 0
    if (section) sectionTitle.current?.focus({ preventScroll: true })
    else title.current?.focus({ preventScroll: true })
  }, [section])

  const modelOptions = [{ value: '', label: '工作区默认' }, ...service.chatModels.map(value => ({ value, label: value }))]
  const modelChoice = service.chatModels.includes(preferences.defaultModel) ? preferences.defaultModel : ''
  const isAdmin = user.role === 'admin'

  return <dialog
    ref={dialog}
    className="app-settings-dialog"
    aria-labelledby={headingId}
    onCancel={event => {
      event.preventDefault()
      if (narrow && section) setSection(null)
      else onClose()
    }}
  >
    <div className="app-settings-frame motion-rise">
      <header className="app-settings-header">
        <div>
          {narrow && section && <button type="button" className="icon-btn" aria-label="返回设置分类" onClick={() => setSection(null)}><ArrowLeft size={19} /></button>}
          <ArtIcon name="settings-sliders" fallback={<Settings2 size={21} />} />
          <h1 ref={title} id={headingId} tabIndex={-1}>设置</h1>
        </div>
        <button type="button" className="icon-btn" aria-label="关闭设置" onClick={onClose}><X size={20} /></button>
      </header>

      <div className="app-settings-grid">
        {(!narrow || !section) && <nav className="app-settings-nav" aria-label="设置分类">
          {SECTIONS.map(({ id, label, icon: Icon, art }) => <button
            key={id}
            type="button"
            className="app-settings-nav-item"
            aria-current={(!narrow && active === id) ? 'page' : undefined}
            onClick={() => setSection(id)}
          ><ArtIcon name={art} fallback={<Icon size={17} aria-hidden="true" />} /><span>{label}</span><ChevronRight size={15} aria-hidden="true" /></button>)}
        </nav>}

        {(!narrow || section) && <div ref={detail} className="app-settings-detail" role="region" aria-labelledby={detailId}>
          <h2 ref={sectionTitle} id={detailId} tabIndex={-1}>{titleText}</h2>
          {active === 'general' && <>
            <section className="app-settings-card">
              <h3>外观主题</h3>
              <ThemeChoices currentId={themeId} onPick={props.onThemeChange} />
              <p>主题保存在当前浏览器。</p>
            </section>
            <section className="app-settings-card">
              <div className="app-settings-row">
                <div><b>助手打开方式</b><p>默认：全局入口全页，编辑器入口宽屏停靠。</p></div>
                <Select label="助手打开方式" value={preferences.assistantLayout} options={LAYOUTS} onValueChange={assistantLayout => onPreferencesChange({ assistantLayout: assistantLayout as SettingsPreferences['assistantLayout'] })} />
              </div>
              <label className="app-settings-row">
                <span><b>等图小游戏</b><p>生成插图时可打开贪吃蛇。</p></span>
                <input type="checkbox" checked={preferences.waitingGame} onChange={event => onPreferencesChange({ waitingGame: event.target.checked })} />
              </label>
              <div className="app-settings-row"><b>帮助与快捷键</b><button type="button" className="secondary-btn" onClick={props.onOpenHelp}>查看快捷键</button></div>
            </section>
          </>}
          {active === 'models' && <>
            <section className="app-settings-card">
              <h3>新对话的默认选项</h3>
              <p>仅用于新对话；已有对话会保留各自的设置。</p>
              <div className="app-settings-row">
                <b>默认回答模式</b>
                <Select label="默认回答模式" value={preferences.defaultMode} options={[{value:'auto',label:'自动'}, {value:'chat',label:'对话'}, {value:'image',label:'生图',disabled:service.checked && !service.imageAvailable}]} onValueChange={defaultMode => onPreferencesChange({ defaultMode: defaultMode as SettingsPreferences['defaultMode'] })} />
              </div>
              <div className="app-settings-row">
                <b>默认对话模型</b>
                <Select label="默认对话模型" value={modelChoice} options={modelOptions} onValueChange={defaultModel => onPreferencesChange({ defaultModel })} />
              </div>
              <div className="app-settings-row">
                <div><b>默认画幅</b><p>用于手动选择「创建图像」的请求。</p></div>
                <Select label="默认画幅" value={preferences.defaultImageSize} options={IMAGE_SIZES} onValueChange={defaultImageSize => onPreferencesChange({ defaultImageSize: defaultImageSize as SettingsPreferences['defaultImageSize'] })} />
              </div>
            </section>
            <section className="app-settings-card">
              <div className="app-settings-row">
                <h3>服务状态</h3>
                <button type="button" className="secondary-btn" disabled={service.loading} onClick={props.onRefreshService}>{service.loading ? '检查中…' : '刷新状态'}</button>
              </div>
              {(service.checked || service.error) && <dl className="app-settings-capabilities">
                <div><dt>对话</dt><dd>{service.available ? service.chatModel ?? '可用' : '不可用'}</dd></div>
                <div><dt>生图</dt><dd>{service.imageAvailable ? service.imageModel ?? '可用' : '不可用'}</dd></div>
                <div><dt>编辑图片</dt><dd>{service.imageEditAvailable ? '可用' : '不可用'}</dd></div>
                <div><dt>搜索与附件</dt><dd>{service.toolsAvailable ? '可用' : '不可用'}</dd></div>
              </dl>}
              {service.error && <p role="status">{service.error}</p>}
            </section>
            {isAdmin && <section className="app-settings-card app-settings-provider-card">
              <button
                type="button"
                className="app-settings-disclosure"
                aria-expanded={providerOpen}
                aria-controls={providerPanelId}
                onClick={() => setProviderOpen(open => !open)}
              >
                <span className="app-settings-disclosure-copy">
                  <b>工作区服务商</b>
                  <small>分别设置工作区的对话和生图服务商。</small>
                </span>
                <ChevronDown className="app-settings-disclosure-icon" size={18} aria-hidden="true" />
              </button>
              {providerOpen && <div id={providerPanelId} className="app-settings-provider-body">
                <AiProviderSettings
                  token={token}
                  onChanged={() => {
                    props.onRefreshService()
                    setCheckKey(key => key + 1)
                  }}
                />
                <AiConnectionCheck key={checkKey} token={token} />
              </div>}
            </section>}
          </>}
          {active === 'personalization' && <AiPersonalizationPanel token={token} embedded />}
          {active === 'documents' && <section className="app-settings-card">
            <div className="app-settings-row">
              <div><b>默认导出格式</b><p>按 Ctrl/⌘ + Shift + E 即可导出当前文档。</p></div>
              <Select label="默认导出格式" value={preferences.exportFormat} options={EXPORTS} onValueChange={exportFormat => onPreferencesChange({ exportFormat: exportFormat as SettingsPreferences['exportFormat'] })} />
            </div>
          </section>}
          {active === 'account' && <>
            <section className="app-settings-card">
              <dl className="app-settings-capabilities">
                {user.name && <div><dt>姓名</dt><dd>{user.name}</dd></div>}
                <div><dt>邮箱</dt><dd>{user.email}</dd></div>
                <div><dt>角色</dt><dd>{isAdmin ? '管理员' : '成员'}</dd></div>
              </dl>
              {isAdmin && <div className="app-settings-row"><b>工作区管理</b><button type="button" className="secondary-btn" onClick={props.onOpenAdmin}><ShieldCheck size={16} />管理中心</button></div>}
              <div className="app-settings-row"><b>当前登录</b><button type="button" className="secondary-btn" onClick={props.onLogout}><LogOut size={16} />退出登录</button></div>
            </section>
            <section className="app-settings-card">
              <h3>对话与数据</h3>
              <p>偏好保存在当前浏览器；AI 自定义指令与记忆随账号保存。</p>
              <div className="app-settings-row">
                <div><b>已归档对话</b><p>按项目查看与恢复归档的对话。</p></div>
                <button type="button" className="secondary-btn" aria-label="查看已归档对话" onClick={props.onOpenArchivedChats}>查看已归档对话</button>
              </div>
              <p>临时对话在主动保存后才会进入历史记录。</p>
            </section>
            <ManagedChatShares key={token} token={token} />
          </>}
        </div>}
      </div>
    </div>
  </dialog>
}
