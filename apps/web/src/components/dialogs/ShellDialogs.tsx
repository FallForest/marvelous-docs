import { Dialog, PromptDialog } from '../ui/Dialog'
import LinkDialog from './LinkDialog'
import type { LinkPrompt } from '../../lib/editor/link-editing'
import type { Doc } from '../../lib/types'

type ShellDialogsProps = {
  renameDoc: Doc | null
  deleteDoc: Doc | null
  purgeDoc: Doc | null
  /** How many rows the empty-trash confirmation would remove; 0 closes it. */
  emptyTrashCount: number
  emptyTrashBusy: boolean
  helpOpen: boolean
  linkPrompt: LinkPrompt | null
  onRename: (doc: Doc, title: string) => void
  onCancelRename: () => void
  onConfirmDelete: (doc: Doc) => void
  onCancelDelete: () => void
  onConfirmPurge: (doc: Doc) => void
  onCancelPurge: () => void
  onConfirmEmptyTrash: () => void
  onCancelEmptyTrash: () => void
  onCloseHelp: () => void
  onInsertLink: (range: LinkPrompt, href: string | null, text?: string) => void
  onCancelLink: () => void
}

const SHORTCUTS: Array<[string, string[]]> = [
  ['搜索与命令面板', ['Ctrl', 'K']],
  ['给选中的文字加链接（有选中时）', ['Ctrl', 'K']],
  ['强制保存', ['Ctrl', 'S']],
  ['按默认格式导出', ['Ctrl', 'Shift', 'E']],
  ['关闭弹层 / 面板', ['Esc']],
  ['发送评论', ['Ctrl', 'Enter']],
  ['代码内换行', ['Enter']],
  ['代码缩进 / 反缩进', ['Tab / Shift+Tab']],
  ['离开代码块，继续正文', ['Ctrl/⌘', 'Enter']],
]

/**
 * Confirm, prompt, and help dialogs owned by the workspace shell.
 *
 * They are grouped here so the shell's JSX stays a readable list of surfaces
 * rather than a wall of modal definitions.
 */
export default function ShellDialogs(props: ShellDialogsProps) {
  const { renameDoc, deleteDoc, purgeDoc, helpOpen, linkPrompt } = props

  return <>
    {renameDoc && <PromptDialog
      title="重命名"
      description={renameDoc.kind === 'folder' ? '给文件夹换一个更清晰的名字。' : '保存名称后，后续正文修改不会自动改名。'}
      label="名称"
      initialValue={renameDoc.title}
      confirmLabel="保存"
      validate={(value) => value ? (value.length > 120 ? '名称不能超过 120 个字符' : null) : '名称不能为空'}
      onSubmit={async (value) => { props.onCancelRename(); if (value !== renameDoc.title || renameDoc.titleMode === 'auto') props.onRename(renameDoc, value) }}
      onClose={props.onCancelRename}
    />}

    {deleteDoc && <Dialog
      title="移到回收站？"
      description={'“' + (deleteDoc.title || '未命名文档') + '”会移到回收站，之后仍可恢复。'}
      confirmLabel="移到回收站"
      danger
      onConfirm={() => props.onConfirmDelete(deleteDoc)}
      onClose={props.onCancelDelete}
    />}

    {purgeDoc && <Dialog
      title="永久删除？"
      description={'“' + (purgeDoc.title || '未命名文档') + '”将无法恢复，相关评论与历史也会一并删除。'}
      confirmLabel="永久删除"
      danger
      onConfirm={() => props.onConfirmPurge(purgeDoc)}
      onClose={props.onCancelPurge}
    />}

    {/*
      Emptying the bin is the bulk version of the same destructive action, so it
      gets the same confirm-with-a-count treatment: the number is what makes the
      dialog informative instead of ceremonial.
    */}
    {props.emptyTrashCount > 0 && <Dialog
      title={'清空回收站？'}
      description={'回收站里的 ' + props.emptyTrashCount + ' 项会被永久删除，无法恢复；相关评论与历史也会一并删除。'}
      confirmLabel="清空回收站"
      danger
      busy={props.emptyTrashBusy}
      onConfirm={props.onConfirmEmptyTrash}
      onClose={props.onCancelEmptyTrash}
    />}

    {helpOpen && <Dialog
      title="快捷键与帮助"
      description="少用鼠标，编辑更快。"
      confirmLabel="知道了"
      cancelLabel="关闭"
      onConfirm={props.onCloseHelp}
      onClose={props.onCloseHelp}
    >
      <dl className="shortcut-list">
        {SHORTCUTS.map(([label, keys]) => <div className="shortcut-row" key={label}>
          <dt>{label}</dt>
          <dd>{keys.map((key) => <kbd key={key}>{key}</kbd>)}</dd>
        </div>)}
      </dl>
      <p className="help-note">代码块中也可在末尾连续按三次 Enter 继续正文；移动、创建副本和删除位于代码块右上角的“⋯”菜单，也可从左侧拖动柄操作。</p>
      <p className="help-note">协作连接断开时请保持页面打开，连接恢复后会继续同步。浏览器可用时会保留本地草稿，重新打开文档时若云端缺少这些文字，可以写回这篇文档、另存为新文档或下载备份；历史版本仅包含已同步到服务器的内容。</p>
    </Dialog>}

    {linkPrompt && <LinkDialog
      key={linkPrompt.requestId}
      prompt={linkPrompt}
      onSave={(href, text) => { props.onInsertLink(linkPrompt, href, text); props.onCancelLink() }}
      onClose={props.onCancelLink}
    />}
  </>
}
