import { pool } from '../core/db.js'

type ProjectRow = {
  projectId: string
  instructions: string | null
  memoryMode: string | null
  projectOwnerId: string
  isShared: boolean
  projectRole: string | null
}

type ChatRow = {
  projectId: string | null
  instructions: string | null
  memoryMode: string | null
  projectOwnerId: string | null
  isShared: boolean
  projectRole: string | null
  archived: boolean
}

function projectContext(row: ProjectRow) {
  // Shared projects are always isolated. An unknown legacy mode is isolated too.
  const memoryMode: 'off' | 'default' | 'project-only' = !row.isShared && (row.memoryMode === 'off' || row.memoryMode === 'default')
    ? row.memoryMode : 'project-only'
  const role: 'owner' | 'edit' | 'chat' =
    row.projectRole === 'owner' || row.projectRole === 'edit' || row.projectRole === 'chat'
      ? row.projectRole
      : 'chat'
  return {
    id: row.projectId,
    instructions: row.instructions ?? '',
    memoryMode,
    projectOwnerId: row.projectOwnerId,
    shared: row.isShared,
    role,
  }
}

type ConversationContext =
  | { project: ReturnType<typeof projectContext> | null; archived: boolean }
  | { error: 'PROJECT_NOT_FOUND' | 'CHAT_NOT_FOUND' }

/**
 * Resolve the writable context for an assistant operation. A first turn can
 * use a visible project; a saved turn needs an owned chat and current project
 * access. Callers validate that at most one identifier was supplied.
 */
export async function resolveAiConversationContext(input: {
  workspaceId: string
  userId: string
  projectId?: string
  chatId?: string
}): Promise<ConversationContext> {
  if (input.projectId) {
    const result = await pool.query<ProjectRow>(
      `SELECT project.id AS "projectId",
              project.instructions,
              project.memory_mode AS "memoryMode",
              project.user_id AS "projectOwnerId",
              project.is_shared AS "isShared",
              access.role AS "projectRole"
       FROM ai_project_access AS access
       JOIN ai_projects AS project
         ON project.id = access.project_id
        AND project.workspace_id = access.workspace_id
       WHERE access.project_id = $1
         AND access.workspace_id = $2
         AND access.user_id = $3`,
      [input.projectId, input.workspaceId, input.userId],
    )
    const project = result.rows[0]
    return project ? { project: projectContext(project), archived: false } : { error: 'PROJECT_NOT_FOUND' }
  }
  if (!input.chatId) return { project: null, archived: false }

  const result = await pool.query<ChatRow>(
    `SELECT project.id AS "projectId",
            project.instructions,
            project.memory_mode AS "memoryMode",
            project.user_id AS "projectOwnerId",
            coalesce(project.is_shared, false) AS "isShared",
            access.role AS "projectRole",
            chat.archived
     FROM ai_chats AS chat
     LEFT JOIN ai_projects AS project
       ON project.id = chat.project_id
      AND project.workspace_id = chat.workspace_id
     LEFT JOIN ai_project_access AS access
       ON access.project_id = project.id
      AND access.workspace_id = project.workspace_id
      AND access.user_id = $3
     WHERE chat.id = $1
       AND chat.workspace_id = $2
       AND chat.user_id = $3
       AND (chat.project_id IS NULL OR access.user_id IS NOT NULL)`,
    [input.chatId, input.workspaceId, input.userId],
  )
  const chat = result.rows[0]
  if (!chat) return { error: 'CHAT_NOT_FOUND' }

  const { projectId, projectOwnerId } = chat
  const project = projectId && projectOwnerId ? projectContext({ ...chat, projectId, projectOwnerId }) : null
  return { project, archived: chat.archived }
}
