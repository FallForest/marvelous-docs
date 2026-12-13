import { pool } from '../core/db.js'
import { projectContextTerms } from '../lib/ai/project-context-terms.js'

export type AiProjectMemoryEntry = { name: string; text: string }

export type LoadAiProjectMemoryInput = {
  workspaceId: string
  userId: string
  projectId: string
  excludeChatId?: string
  query: string
}

export type AiProjectMemoryCandidate = {
  chatId: string
  turnIndex: number
  title: string
  text: string
}

export type LoadAiPersonalHistoryInput = {
  workspaceId: string
  userId: string
  excludeChatId?: string
  excludeProjectId?: string
  query: string
}

export type AiCrossChatMemoryPolicyInput = {
  personalized: boolean
  memoryEnabled: boolean
  historyEnabled: boolean
  memoryMode?: 'off' | 'project-only' | 'default'
  shared?: boolean
  scope: 'project' | 'personal'
}

/** Explicit requests to resume may recall the newest settled exchange without a topic match. */
export function isAiMemoryResumptionRequest(query: string): boolean {
  const text = query.toLowerCase().replace(/’/g, "'").trim().replace(/[.!?。！？\s]+$/u, '')
  return /^(?:(?:let's|please)\s+)?(?:pick up where we left off|(?:continue|resume) (?:our |the )?(?:last|previous) (?:chat|conversation))(?:,? please)?$/.test(text)
    || /^(?:请)?(?:(?:继续|接着)(?:上次|之前)(?:的?(?:对话|聊天|话题)|聊(?:的)?)|继续聊(?:上次|之前)(?:的?(?:对话|聊天|话题)|聊的)?)(?:吧|一下)?$/u.test(text)
}

/** The one gate for cross-chat recall, independent of project or account scope. */
export function canUseAiCrossChatMemory(input: AiCrossChatMemoryPolicyInput): boolean {
  if (!input.personalized || !input.memoryEnabled || !input.historyEnabled) return false
  if (input.scope === 'project') return input.memoryMode !== 'off'
  return !input.shared && (!input.memoryMode || input.memoryMode === 'default')
}

const RECENT_CHAT_LIMIT = 48
const MAX_ENTRIES = 3
const MAX_TOTAL_CHARS = 6200
const TARGET_EXCERPT_CHARS = 1040
const MIN_EXCERPT_CHARS = 200
const ROLE_OVERHEAD = 12

type MemoryRow = {
  id: string
  title: string | null
  idx: number
  role: string
  content: string
  score: number
  adj_role: string | null
  adj_content: string | null
}

function memoryCtes(purpose: 'history-recall' | 'project-summary'): string {
  const activity = purpose === 'project-summary' ? 'coalesce(c.project_memory_activity_at, c.created_at)' : 'c.updated_at'
  return `
WITH recent AS (
  SELECT
    c.id,
    c.title,
    c.messages,
    c.created_at,
    c.updated_at,
    c.project_memory_turn_times,
    (
      SELECT count(*)
      FROM unnest($5::text[]) AS term
      WHERE c.title IS NOT NULL AND strpos(lower(c.title), term) > 0
    )::int AS title_hits
  FROM ai_chats c
  WHERE c.workspace_id = $1
    AND c.archived = false
    AND c.id IS DISTINCT FROM $4::uuid
    AND (
      ($6 = 'project'
        AND c.project_id = $3
        AND EXISTS (
          SELECT 1 FROM ai_project_access
          WHERE project_id = $3 AND workspace_id = $1 AND user_id = $2
        ))
      OR ($6 = 'personal'
        AND c.user_id = $2
        AND ($7::uuid IS NULL OR c.project_id IS DISTINCT FROM $7::uuid)
        AND (
          c.project_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM ai_projects p
            WHERE p.id = c.project_id
              AND p.workspace_id = c.workspace_id
              AND p.user_id = $2
              AND p.is_shared = false
              AND p.memory_mode = 'default'
          )
        ))
    )
  ORDER BY ${activity} DESC, c.id DESC
  LIMIT ${RECENT_CHAT_LIMIT}
),
eligible AS (
  SELECT
    r.id,
    r.title,
    r.updated_at,
    r.title_hits,
    (u.ord - 1)::int AS idx,
    u.turn->>'role' AS role,
    u.turn->>'content' AS content
  FROM recent r
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(r.messages) = 'array' THEN r.messages ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS u(turn, ord)
  WHERE u.turn->>'role' IN ('user', 'assistant')
    AND coalesce(u.turn->>'status', 'complete') = 'complete'
    AND coalesce(u.turn->>'kind', 'text') = 'text'
    AND jsonb_typeof(coalesce(u.turn->'content', 'null'::jsonb)) = 'string'
    AND btrim(u.turn->>'content') <> ''
)
`
}

const MEMORY_SQL = `${memoryCtes('history-recall')},
settled AS (
  SELECT DISTINCT id FROM eligible WHERE role = 'assistant'
),
scored AS (
  SELECT
    e.*,
    agg.content_hits,
    agg.combined_hits,
    agg.identifier_hit
  FROM eligible e
  JOIN settled s ON s.id = e.id
  CROSS JOIN LATERAL (
    SELECT
      count(*) FILTER (
        WHERE strpos(lower(e.content), term) > 0
      )::int AS content_hits,
      count(DISTINCT term) FILTER (
        WHERE strpos(lower(e.content), term) > 0
          OR (
            e.title IS NOT NULL
            AND strpos(lower(e.title), term) > 0
          )
      )::int AS combined_hits,
      coalesce(bool_or(
        term ~ '[0-9]'
        AND length(term) >= 4
        AND (
          strpos(lower(e.content), term) > 0
          OR (
            e.title IS NOT NULL
            AND strpos(lower(e.title), term) > 0
          )
        )
      ), false) AS identifier_hit
    FROM unnest($5::text[]) AS term
  ) agg
),
qualified AS (
  SELECT *
  FROM scored
  WHERE ($8::boolean AND role = 'assistant')
    OR (NOT $8::boolean AND (
      combined_hits >= 2
      OR (cardinality($5::text[]) = 1 AND combined_hits >= 1)
      OR identifier_hit
    ))
),
best AS (
  SELECT DISTINCT ON (id)
    id, title, updated_at, idx, role, content, content_hits, title_hits, identifier_hit,
    (content_hits + 2 * title_hits)::int AS score
  FROM qualified
  ORDER BY id, identifier_hit DESC, content_hits DESC, (role = 'assistant') DESC, idx DESC
),
picked AS (
  SELECT
    b.id, b.title, b.updated_at, b.idx, b.role, b.content, b.score,
    b.identifier_hit,
    adj.role AS adj_role,
    adj.content AS adj_content
  FROM best b
  LEFT JOIN LATERAL (
    SELECT e2.role, e2.content
    FROM eligible e2
    WHERE e2.id = b.id
      AND (
        (b.role = 'user' AND e2.idx = b.idx + 1 AND e2.role = 'assistant')
        OR (b.role = 'assistant' AND e2.idx = b.idx - 1 AND e2.role = 'user')
      )
    ORDER BY e2.idx ASC
    LIMIT 1
  ) adj ON true
  WHERE b.score > 0 OR $8::boolean
)
SELECT
  p.id::text AS id,
  p.title,
  p.idx,
  p.role,
  substring(
    p.content
    FROM greatest(
      1,
      least(
        coalesce(hit.hit_pos - 1300, 1),
        greatest(1, length(p.content) - 2599)
      )
    )
    FOR 2600
  ) AS content,
  p.score,
  p.adj_role,
  left(p.adj_content, 2600) AS adj_content
FROM picked p
CROSS JOIN LATERAL (
  SELECT min(strpos(lower(p.content), term)) AS hit_pos
  FROM unnest($5::text[]) AS term
  WHERE strpos(lower(p.content), term) > 0
) hit
ORDER BY p.identifier_hit DESC, p.score DESC, p.updated_at DESC, p.id DESC
LIMIT CASE WHEN $8::boolean THEN 1 ELSE ${MAX_ENTRIES} END
`

const PROJECT_CANDIDATES_SQL = `${memoryCtes('project-summary')},
project_enabled AS (
  SELECT EXISTS (
    SELECT 1 FROM ai_projects p
    WHERE p.id = $3::uuid AND p.workspace_id = $1 AND p.memory_mode <> 'off'
  ) AS enabled
),
dated AS (
  SELECT r.id, r.title, turn.turn_index AS idx, left(turn.content, 1200) AS text,
    coalesce((r.project_memory_turn_times ->> turn.turn_index::text)::timestamptz, r.created_at) AS settled_at
  FROM recent r
  CROSS JOIN project_enabled pe
  CROSS JOIN LATERAL ai_settled_memory_turns(r.messages) AS turn
  WHERE pe.enabled
),
ranked AS (
  SELECT *, row_number() OVER (PARTITION BY id ORDER BY settled_at DESC, idx DESC) AS chat_rank
  FROM dated
)
SELECT id::text AS chat_id, idx AS turn_index, coalesce(title, '') AS title, text
FROM ranked
WHERE chat_rank <= 3
ORDER BY settled_at DESC, id DESC, idx DESC
LIMIT 12
`

/** Load bounded user statements for later local project-summary synthesis. */
export async function loadAiProjectMemoryCandidates(
  input: Omit<LoadAiProjectMemoryInput, 'query'>,
): Promise<AiProjectMemoryCandidate[]> {
  const result = await pool.query<{
    chat_id: string
    turn_index: number
    title: string
    text: string
  }>(PROJECT_CANDIDATES_SQL, [
    input.workspaceId,
    input.userId,
    input.projectId,
    input.excludeChatId ?? null,
    [],
    'project',
    null,
  ])
  return result.rows.map((row) => ({
    chatId: row.chat_id,
    turnIndex: row.turn_index,
    title: row.title.trim().slice(0, 160) || '项目对话',
    text: row.text.slice(0, 1200).replace(/[\uD800-\uDBFF]$/u, '').trim(),
  })).filter((row) => row.text.length > 0)
}

/** Collapse line noise so excerpts stay dense. */
function normaliseContent(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Trim a turn to a bounded window, centred on the first matching term when
 * that term occurs inside the longer content.
 */
function excerpt(content: string, terms: readonly string[], budget: number): string {
  const text = normaliseContent(content)
  if (text.length <= budget) return text

  const lower = text.toLowerCase()
  let hit = -1
  for (const term of terms) {
    if (!term) continue
    const at = lower.indexOf(term)
    if (at >= 0 && (hit < 0 || at < hit)) hit = at
  }

  let start = 0
  if (hit >= 0) start = Math.max(0, hit - Math.floor(budget / 2))
  if (start + budget > text.length) start = Math.max(0, text.length - budget)

  const end = Math.min(text.length, start + budget)
  let slice = text.slice(start, end).trim()
  if (start > 0) slice = `…${slice}`
  if (end < text.length) slice = `${slice}…`
  return slice
}

function label(role: string): string {
  return role === 'assistant' ? 'Assistant' : 'User'
}

/**
 * Recall a few matching project chats as bounded, role-marked excerpts.
 *
 * Access comes from `ai_project_access` for the caller's exact workspace/user
 * pair, so a nonmember gets no memory at all. Once admitted, recall spans every
 * author's chats in that exact project and workspace: shared project memory is
 * project memory, not one member's history. Archived chats, the current chat,
 * unsettled turns, and the lexical signal rules all still apply.
 *
 * Only settled text turns are eligible, and a chat must contain at least one
 * settled assistant turn before it can be recalled. A matching user question
 * always brings its adjacent assistant answer along, even when that answer
 * shares no query terms, because the answer is usually the point of recall.
 *
 * A turn is recalled only on a real query signal: two or more distinct query
 * terms found across its title and body together, a lone meaningful term that
 * matches, or a matched distinctive alphanumeric identifier. A term counts
 * once even when it appears in both the title and the body, so one incidental
 * overlap — a common Han bigram such as 蓝色 in an otherwise unrelated
 * question — never recalls an unrelated conversation.
 */
async function loadAiMemory(
  input: LoadAiProjectMemoryInput | LoadAiPersonalHistoryInput,
  scope: 'project' | 'personal',
  latest = false,
): Promise<AiProjectMemoryEntry[]> {
  const terms = latest ? [] : projectContextTerms(input.query ?? '', { meaningful: true, limit: 16 })
  if (!latest && terms.length === 0) return []

  const result = await pool.query<MemoryRow>(MEMORY_SQL, [
    input.workspaceId,
    input.userId,
    scope === 'project' && 'projectId' in input ? input.projectId : null,
    input.excludeChatId ?? null,
    terms,
    scope,
    scope === 'project' ? null : ('excludeProjectId' in input ? input.excludeProjectId : undefined) ?? null,
    latest,
  ])
  const rows = result.rows

  const entries: AiProjectMemoryEntry[] = []
  let remaining = MAX_TOTAL_CHARS

  for (const row of rows) {
    if (remaining <= MIN_EXCERPT_CHARS) break

    const bestIsUser = row.role === 'user'
    const question = bestIsUser ? row.content : row.adj_role === 'user' ? row.adj_content : null
    const answer = bestIsUser ? (row.adj_role === 'assistant' ? row.adj_content : null) : row.content

    const parts: string[] = []
    const push = (role: string, content: string | null) => {
      if (!content) return
      const budget = Math.min(TARGET_EXCERPT_CHARS, Math.max(0, remaining - ROLE_OVERHEAD))
      if (budget < MIN_EXCERPT_CHARS) return
      const clipped = excerpt(content, terms, budget)
      if (!clipped) return
      const line = `${label(role)}: ${clipped}`
      parts.push(line)
      remaining -= line.length + 2
    }

    push('user', question)
    push('assistant', answer)

    if (parts.length === 0) continue

    const title = typeof row.title === 'string' ? row.title.trim() : ''
    entries.push({
      name: (title || 'Untitled project chat').slice(0, 160),
      text: parts.join('\n\n'),
    })
  }

  return entries
}

export function loadAiProjectMemory(input: LoadAiProjectMemoryInput): Promise<AiProjectMemoryEntry[]> {
  return loadAiMemory(input, 'project')
}

export function loadAiPersonalHistory(input: LoadAiPersonalHistoryInput): Promise<AiProjectMemoryEntry[]> {
  return loadAiMemory(input, 'personal')
}

export function loadLatestSettledAiMemory(
  input: LoadAiProjectMemoryInput | LoadAiPersonalHistoryInput,
): Promise<AiProjectMemoryEntry[]> {
  return loadAiMemory(input, 'projectId' in input ? 'project' : 'personal', true)
}
