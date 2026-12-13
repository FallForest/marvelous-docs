import { FileText, House, Plus, Sparkles, UserRound } from 'lucide-react'
import ArtIcon from '../ui/ArtIcon'

type Props = {
  active: 'home' | 'all' | null
  onHome: () => void
  onAll: () => void
  onCreate: () => void
  onAssistant: () => void
  onMore: () => void
}

/**
 * Phone-only primary navigation. iOS keeps the destinations reachable in a
 * bottom bar instead of a hidden drawer, so the thumb can switch screens in one
 * tap and the sidebar becomes the account/tree sheet behind "我的".
 */
export default function MobileTabBar({ active, onHome, onAll, onCreate, onAssistant, onMore }: Props) {
  return <nav className="mobile-tabbar" aria-label="主导航">
    <button type="button" className={active === 'home' ? 'is-active' : undefined} aria-current={active === 'home' ? 'page' : undefined} onClick={onHome}>
      <ArtIcon name="home" fallback={<House size={20} aria-hidden="true" />} /><span>首页</span>
    </button>
    <button type="button" className={active === 'all' ? 'is-active' : undefined} aria-current={active === 'all' ? 'page' : undefined} onClick={onAll}>
      <ArtIcon name="document" fallback={<FileText size={20} aria-hidden="true" />} /><span>文档</span>
    </button>
    <button type="button" className="mobile-tabbar-create" aria-label="新建文档" onClick={onCreate}>
      <span className="mobile-tabbar-create-mark"><ArtIcon name="new-document" fallback={<Plus size={21} aria-hidden="true" />} /></span><span>新建</span>
    </button>
    <button type="button" onClick={onAssistant}>
      <ArtIcon name="idea-bulb" fallback={<Sparkles size={20} aria-hidden="true" />} /><span>AI</span>
    </button>
    <button type="button" onClick={onMore}>
      <ArtIcon name="members" fallback={<UserRound size={20} aria-hidden="true" />} /><span>我的</span>
    </button>
  </nav>
}
