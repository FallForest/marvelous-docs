import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';
import { api } from '../../lib/endpoints';
import type { AiProject, AiProjectMember } from '../../lib/ai';
import { createFocusReturn } from '../../lib/focus';
import '../../styles/ai-project-share.css';

export interface AiProjectShareDialogProps {
  token: string;
  project: AiProject;
  onChanged: () => void;
  onLeave: () => void;
  onClose: () => void;
}

type MemberRole = AiProjectMember['role'];
/** Roles an owner can assign: chat collaborators can still create chats. */
type CollaboratorRole = 'chat' | 'edit';
type Person = { id: string; name: string; email: string };
type PendingConfirm = { kind: 'remove'; member: AiProjectMember } | { kind: 'leave' };
const roleLabel = (role: MemberRole) =>
  role === 'owner' ? '所有者' : role === 'edit' ? '可编辑' : '对话';

export default function AiProjectShareDialog({
  token, project, onChanged, onLeave, onClose,
}: AiProjectShareDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pendingRef = useRef<string | null>(null);
  const uid = useId();
  const [members, setMembers] = useState<AiProjectMember[]>([]);
  const [directory, setDirectory] = useState<Person[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [inviteRole, setInviteRole] = useState<CollaboratorRole>('chat');
  const [loading, setLoading] = useState(true);
  const [dirLoading, setDirLoading] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState<PendingConfirm | null>(null);

  const self = members.find((member) => member.isSelf);
  const myRole: MemberRole = self?.role ?? project.role ?? 'owner';
  const isOwner = myRole === 'owner';
  const canEdit = isOwner || myRole === 'edit';
  const memberIds = new Set(members.map((member) => member.id));
  const candidates = directory.filter((person) => !memberIds.has(person.id));
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusReturn = createFocusReturn();
    focusReturn.record();
    if (!dialog.open) dialog.showModal();
    headingRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
      focusReturn.restore({ overlay: dialog });
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    setLoading(true);
    setError('');
    (async () => {
      try {
        const result = await api.aiProjectMembers(token, project.id, controller.signal);
        if (!alive) return;
        setMembers(result.members);
        // Older servers omit project.role; a missing role means the caller owns it.
        const role = result.members.find((member) => member.isSelf)?.role
          ?? project.role ?? 'owner';
        if (role !== 'owner' && role !== 'edit') return;
        setDirLoading(true);
        try {
          const people = await api.members(token);
          if (alive) {
            setDirectory(people.members.map((member) => ({
              id: member.id,
              name: member.name?.trim() || member.email,
              email: member.email,
            })));
          }
        } catch {
          if (alive && !controller.signal.aborted) setError('无法加载工作区成员，请重试。');
        } finally {
          if (alive) setDirLoading(false);
        }
      } catch {
        if (alive && !controller.signal.aborted) setError('无法加载共享成员，请重试。');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; controller.abort(); };
  }, [token, project.id, project.role]);
  const reload = async () => {
    const result = await api.aiProjectMembers(token, project.id);
    setMembers(result.members);
  };
  const perform = async (key: string, message: string, action: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = key;
    setPending(key);
    setError('');
    try { await action(); } catch { setError(message); }
    finally { pendingRef.current = null; setPending(null); }
  };
  const invite = () => {
    const selected = candidates.find((person) => person.id === selectedId);
    if (!selected) { setError('请选择要邀请的成员。'); return; }
    void perform('invite', '无法邀请成员，请重试。', async () => {
      await api.setAiProjectMember(token, project.id, selected.id, inviteRole);
      setSelectedId('');
      setInviteRole('chat');
      await reload();
      onChanged();
    });
  };
  const changeRole = (member: AiProjectMember, role: CollaboratorRole) => {
    if (!isOwner || member.isSelf || member.role === 'owner' || role === member.role) return;
    void perform(`role:${member.id}`, '无法更新成员权限，请重试。', async () => {
      await api.setAiProjectMember(token, project.id, member.id, role);
      await reload();
      onChanged();
    });
  };
  const remove = (member: AiProjectMember) => {
    if (!isOwner || member.isSelf || member.role === 'owner') return;
    void perform(`remove:${member.id}`, '无法移除成员，请重试。', async () => {
      await api.removeAiProjectMember(token, project.id, member.id);
      setConfirming(null);
      await reload();
      onChanged();
    });
  };
  const leave = () => {
    if (!self || isOwner) return;
    void perform('leave', '无法退出共享项目，请重试。', async () => {
      await api.removeAiProjectMember(token, project.id, self.id);
      onLeave();
    });
  };
  const confirmPending = () => {
    if (!confirming) return;
    if (confirming.kind === 'remove') remove(confirming.member);
    else leave();
  };
  const cancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <dialog ref={dialogRef} className="ai-project-dialog ai-project-share"
      aria-labelledby={`${uid}-title`} onCancel={cancel}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="ai-project-dialog__header">
        <h2 id={`${uid}-title`} ref={headingRef} tabIndex={-1}>共享项目</h2>
        <button type="button" aria-label="关闭共享项目" onClick={onClose}>关闭</button>
      </div>
      <div className="ai-project-dialog__body" aria-busy={pending !== null}>
        {error && <p className="ai-project-share__error" role="alert">{error}</p>}
        {confirming && (
          <div
            role="group"
            aria-label={confirming.kind === 'remove'
              ? `确认移除 ${confirming.member.name}`
              : '确认退出共享项目'}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: '10px 12px',
              border: '1px solid var(--danger-line)',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--danger-soft)',
            }}
          >
            <p style={{
              margin: 0,
              color: 'var(--danger)',
              fontSize: 12,
              lineHeight: 1.6,
              overflowWrap: 'anywhere',
            }}>
              {confirming.kind === 'remove'
                ? `确定将“${confirming.member.name}”移出共享项目吗？`
                : '确定退出共享项目吗？退出后你将无法查看此项目。'}
            </p>
            <div className="ai-project-share__actions" style={{ justifyContent: 'flex-end' }}>
              <button type="button" disabled={pending !== null} onClick={() => setConfirming(null)}>
                取消
              </button>
              <button type="button" disabled={pending !== null} onClick={confirmPending}>
                {confirming.kind === 'remove' ? '确认移除' : '确认退出'}
              </button>
            </div>
          </div>
        )}
        <section aria-labelledby={`${uid}-members`}>
          <h3 id={`${uid}-members`}>当前成员</h3>
          {loading ? (
            <p className="ai-project-share__status" role="status">正在加载成员…</p>
          ) : members.length === 0 ? (
            <p className="ai-project-share__empty">暂无共享成员。</p>
          ) : (
            <ul className="ai-project-share__members">
              {members.map((member) => (
                <li key={member.id} className="ai-project-share__member">
                  <div className="ai-project-share__identity">
                    <span className="ai-project-share__name">
                      {member.name}{member.isSelf && <span className="ai-project-share__self">（你）</span>}
                    </span>
                    <span className="ai-project-share__email">{member.email}</span>
                  </div>
                  {isOwner && !member.isSelf && member.role !== 'owner' ? (
                    <div className="ai-project-share__actions">
                      <select aria-label={`权限·${member.name}`} value={member.role}
                        disabled={pending !== null}
                        onChange={(e) => changeRole(member, e.target.value as CollaboratorRole)}>
                        <option value="chat">对话</option>
                        <option value="edit">编辑</option>
                      </select>
                      <button type="button" disabled={pending !== null}
                        onClick={() => setConfirming({ kind: 'remove', member })}>
                        移除
                      </button>
                    </div>
                  ) : (
                    <span className="ai-project-share__role">{roleLabel(member.role)}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        {canEdit && (
          <section aria-labelledby={`${uid}-invite`}>
            <h3 id={`${uid}-invite`}>邀请成员</h3>
            <p id={`${uid}-hint`} className="ai-project-share__hint">
              受邀成员可以查看项目中的已有对话和资料，也可以新建对话。共享后，记忆仅限此项目。
            </p>
            <div className="ai-project-share__invite">
              <label htmlFor={`${uid}-member`}>成员</label>
              <select id={`${uid}-member`} value={selectedId}
                disabled={pending !== null || dirLoading} aria-describedby={`${uid}-hint`}
                onChange={(e) => setSelectedId(e.target.value)}>
                <option value="">{dirLoading ? '正在加载…' : '请选择成员'}</option>
                {candidates.map((person) => (
                  <option key={person.id} value={person.id}>{person.name}（{person.email}）</option>
                ))}
              </select>
              <label htmlFor={`${uid}-role`}>邀请权限</label>
              <select id={`${uid}-role`} value={inviteRole} disabled={pending !== null}
                onChange={(e) => setInviteRole(e.target.value as CollaboratorRole)}>
                <option value="chat">对话</option>
                <option value="edit">编辑</option>
              </select>
              <button type="button" disabled={pending !== null || !selectedId} onClick={invite}>
                邀请成员
              </button>
            </div>
            {!dirLoading && candidates.length === 0 && (
              <p className="ai-project-share__empty">工作区中没有可邀请的成员。</p>
            )}
          </section>
        )}
      </div>
      {!isOwner && self && (
        <div className="ai-project-dialog__footer">
          <div className="ai-project-dialog__footer-actions">
            <button type="button" disabled={pending !== null}
              onClick={() => setConfirming({ kind: 'leave' })}>
              退出共享项目
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}