import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import Fastify, { type FastifyInstance } from 'fastify';

import { socketUrl } from './socket-url.js';

const MIGRATION_FILES = [
  '001_initial.sql',
  '009_ai_chat_history.sql',
  '015_ai_projects.sql',
  '016_ai_project_sources.sql',
  '017_ai_project_memory.sql',
  '018_ai_project_members.sql',
  '021_ai_project_document_sources.sql'
];

async function loadMigration(fileName: string): Promise<string> {
  const sql = await readFile(new URL(`../migrations/${fileName}`, import.meta.url), 'utf8');
  return fileName === '001_initial.sql'
    ? sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
    : sql;
}

test('shared project source ACL', async () => {
  const db = new PGlite();
  let server: PGLiteSocketServer | undefined;
  let app: FastifyInstance | undefined;
  let pool: { options: { max?: number }; end: () => Promise<void> } | undefined;

  const ws = randomUUID();
  const owner = randomUUID();
  const editor = randomUUID();
  const chater = randomUUID();
  const outsider = randomUUID();
  const project = randomUUID();

  try {
    for (const fileName of MIGRATION_FILES) {
      await db.exec(await loadMigration(fileName));
    }
    await db.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [ws, 'W']);
    await db.query(
      `INSERT INTO users (id, email, name, password_hash)
       VALUES ($1,$2,$3,$4),($5,$6,$7,$8),($9,$10,$11,$12),($13,$14,$15,$16)`,
      [owner, 'o@x.test', 'O', 'h', editor, 'e@x.test', 'E', 'h', chater, 'c@x.test', 'C', 'h', outsider, 'z@x.test', 'Z', 'h']
    );
    await db.query(
      `INSERT INTO memberships (workspace_id, user_id, role)
       VALUES ($1,$2,'admin'),($1,$3,'member'),($1,$4,'member'),($1,$5,'member')`,
      [ws, owner, editor, chater, outsider]
    );
    await db.query(
      `INSERT INTO ai_projects (id, workspace_id, user_id, name, instructions, is_shared, memory_mode)
       VALUES ($1,$2,$3,$4,$5,true,'project-only')`,
      [project, ws, owner, 'P', '']
    );
    await db.query(
      `INSERT INTO ai_project_members (project_id, workspace_id, user_id, role)
       VALUES ($1,$2,$3,$4),($1,$2,$5,$6)`,
      [project, ws, editor, 'edit', chater, 'chat']
    );

    server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 4 });
    await server.start();
    process.env.DATABASE_URL = socketUrl(server);

    pool = (await import('../src/core/db.js')).pool;
    pool.options.max = 1;

    app = Fastify();
    const deps = {
      authenticate: {
        preHandler: async (request: any) => {
          const sub = String(request.headers['x-user'] ?? owner);
          Object.assign(request, { user: { sub, workspaceId: ws, email: `${sub}@x.test` } });
        }
      },
      rateLimit: () => async () => undefined
    };
    const { registerAiProjectSourceRoutes } = await import('../src/routes/ai-project-sources.js');
    registerAiProjectSourceRoutes(app, deps);
    await app.ready();

    const call = (method: string, url: string, user: string, payload?: unknown) =>
      app!.inject({ method: method as any, url, headers: { 'x-user': user }, ...(payload ? { payload } : {}) });

    const base = `/api/v1/ai/projects/${project}/sources`;
    const text = { kind: 'text', name: 'notes.txt', text: 'hello world' };

    assert.equal((await call('GET', base, outsider)).statusCode, 404);
    assert.equal((await call('POST', base, outsider, text)).statusCode, 404);
    assert.equal((await call('POST', base, chater, text)).statusCode, 403);
    assert.equal((await call('GET', base, chater)).statusCode, 200);

    const created = await call('POST', base, editor, text);
    assert.equal(created.statusCode, 201, created.body);
    const sourceId = created.json().source.id;
    const stored = await db.query<{ user_id: string }>(
      'SELECT user_id FROM ai_project_sources WHERE id = $1',
      [sourceId]
    );
    assert.equal(stored.rows[0].user_id, owner);

    assert.equal((await call('GET', base, owner)).json().sources.length, 1);
    assert.equal((await call('GET', base, chater)).json().sources.length, 1);
    const raw = await call('GET', `${base}/${sourceId}`, chater);
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.body, 'hello world');
    assert.equal((await call('GET', `${base}/${sourceId}`, outsider)).statusCode, 404);

    // Reply from another member's ongoing chat, in the same project.
    const chat = randomUUID();
    const messageId = randomUUID();
    await db.query(
      `INSERT INTO ai_chats (id, workspace_id, user_id, project_id, title, messages)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [chat, ws, chater, project, 'C', JSON.stringify([
        { id: 'u1', role: 'user', content: 'q', status: 'complete' },
        { id: messageId, role: 'assistant', content: 'answer', status: 'complete' }
      ])]
    );
    const reply = await call('POST', base, editor, { kind: 'reply', chatId: chat, messageId });
    assert.equal(reply.statusCode, 201, reply.body);
    const again = await call('POST', base, editor, { kind: 'reply', chatId: chat, messageId });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().source.id, reply.json().source.id);

    // Archived chat: only its author may quote it.
    const archived = randomUUID();
    const archivedMessage = randomUUID();
    await db.query(
      `INSERT INTO ai_chats (id, workspace_id, user_id, project_id, title, archived, messages)
       VALUES ($1,$2,$3,$4,$5,true,$6::jsonb)`,
      [archived, ws, chater, project, 'A', JSON.stringify([
        { id: archivedMessage, role: 'assistant', content: 'old answer', status: 'complete' }
      ])]
    );
    // A chat member never adds sources, even from its own chat.
    assert.equal((await call('POST', base, chater, {
      kind: 'reply', chatId: archived, messageId: archivedMessage
    })).statusCode, 403);

    // Somebody else's archived conversation is not quotable.
    const denied = await call('POST', base, editor, {
      kind: 'reply', chatId: archived, messageId: archivedMessage
    });
    assert.equal(denied.statusCode, 404);
    assert.equal(denied.json().error.code, 'MESSAGE_NOT_FOUND');

    // An editor's own archived conversation stays quotable.
    const ownArchived = randomUUID();
    const ownArchivedMessage = randomUUID();
    await db.query(
      `INSERT INTO ai_chats (id, workspace_id, user_id, project_id, title, archived, messages)
       VALUES ($1,$2,$3,$4,$5,true,$6::jsonb)`,
      [ownArchived, ws, editor, project, 'AE', JSON.stringify([
        { id: ownArchivedMessage, role: 'assistant', content: 'my old answer', status: 'complete' }
      ])]
    );
    assert.equal((await call('POST', base, editor, {
      kind: 'reply', chatId: ownArchived, messageId: ownArchivedMessage
    })).statusCode, 201);

    // Deletion: a chat member matches no row, an editor may remove any source.
    assert.equal((await call('DELETE', `${base}/${sourceId}`, chater)).statusCode, 404);
    assert.equal((await call('DELETE', `${base}/${sourceId}`, outsider)).statusCode, 404);
    assert.equal((await call('DELETE', `${base}/${sourceId}`, editor)).statusCode, 204);
    assert.equal((await call('DELETE', `${base}/${sourceId}`, owner)).statusCode, 404);
  } finally {
    await app?.close();
    await pool?.end();
    await server?.stop();
    await db.close();
  }
});
