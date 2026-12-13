import { pool } from '../core/db.js';
import type { AiStoredFile } from '../lib/ai/files.js';
import { projectContextTerms } from '../lib/ai/project-context-terms.js';

const MAX_TEXTS = 6;
const MAX_TEXT_CHARS = 6_000;
const MAX_TOTAL_CHARS = 12_000;

const TEXTUAL_MIME = new Set([
  'application/json', 'application/xml', 'application/javascript',
  'application/x-yaml', 'application/yaml', 'application/csv',
  'application/sql', 'application/graphql', 'application/x-sh',
]);

type SourceRow = {
  id: string;
  name: string;
  mimeType: AiStoredFile['mimeType'];
  size: number | string;
  searchText: string | null;
};

export type AiProjectSourceContext = {
  texts: { name: string; text: string }[];
  files: AiStoredFile[];
};

function score(source: SourceRow, terms: string[]): number {
  const title = source.name.toLowerCase();
  const body = (source.searchText ?? '').toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (title.includes(term)) total += 3;
    if (body.includes(term)) total += 1;
  }
  return total;
}

function isTextual(mimeType: string): boolean {
  return mimeType.startsWith('text/') || TEXTUAL_MIME.has(mimeType);
}

export async function loadAiProjectSourceContext(input: {
  workspaceId: string;
  userId: string;
  projectId: string;
  query: string;
  fileCount: number;
  fileBytes: number;
}): Promise<AiProjectSourceContext> {
  const { rows } = await pool.query<SourceRow>(
    `SELECT id, name, mime_type AS "mimeType", size, search_text AS "searchText"
       FROM ai_project_sources
      WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
      ORDER BY created_at DESC, id DESC`,
    [input.projectId, input.workspaceId, input.userId],
  );

  const terms = projectContextTerms(input.query);
  const ranked = rows
    .map((row, index) => ({ row, index, score: score(row, terms) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.row);

  const texts: { name: string; text: string }[] = [];
  let remaining = MAX_TOTAL_CHARS;
  for (const row of ranked) {
    if (texts.length >= MAX_TEXTS || remaining <= 0) break;
    if (!isTextual(row.mimeType) || !row.searchText) continue;
    const text = row.searchText.slice(0, Math.min(MAX_TEXT_CHARS, remaining));
    if (!text) continue;
    texts.push({ name: row.name, text });
    remaining -= text.length;
  }

  const fileLimit = Math.max(0, input.fileCount);
  const byteLimit = Math.max(0, input.fileBytes);
  const selected: SourceRow[] = [];
  let usedBytes = 0;
  for (const row of ranked) {
    if (selected.length >= fileLimit) break;
    if (isTextual(row.mimeType)) continue;
    const size = Number(row.size) || 0;
    if (size > byteLimit - usedBytes) continue; // oversized: skip, keep scanning
    selected.push(row);
    usedBytes += size;
  }

  if (selected.length === 0) return { texts, files: [] };

  const stored = await pool.query<AiStoredFile>(
    `SELECT id, name, mime_type AS "mimeType", size, data
       FROM ai_project_sources
      WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
        AND id = ANY($4::uuid[])`,
    [input.projectId, input.workspaceId, input.userId, selected.map((row) => row.id)],
  );
  const byId = new Map(stored.rows.map((row) => [row.id, row]));

  const files: AiStoredFile[] = [];
  for (const row of selected) {
    const found = byId.get(row.id);
    if (!found) continue;
    files.push({
      id: found.id,
      name: found.name,
      mimeType: found.mimeType,
      size: found.size,
      data: found.data,
    });
  }

  return { texts, files };
}