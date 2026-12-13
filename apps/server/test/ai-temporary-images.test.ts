import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import Fastify, { type FastifyInstance } from 'fastify';

import { socketUrl } from './socket-url.js';

const IMPORT_URL = '/api/v1/ai/chats/import-temporary';
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2r8AAAAASUVORK5CYII=';
const TXT_CONTENT = 'Temporary chat file fixture notes.\n';
const TXT_BASE64 = Buffer.from(TXT_CONTENT, 'utf8').toString('base64');
const TXT_SIZE = Buffer.byteLength(TXT_CONTENT, 'utf8');
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIGRATION_FILES = [
  '001_initial.sql',
  '009_ai_chat_history.sql',
  '010_ai_chat_files.sql',
  '012_ai_chat_shares.sql',
  '013_ai_gallery_visibility.sql',
  '014_ai_chat_pins.sql',
  '015_ai_projects.sql',
  '016_ai_project_sources.sql',
  '017_ai_project_memory.sql',
  '018_ai_project_members.sql',
  // The import route writes `ai_chats.study_mode`, so the column must exist
  // before this fixture registers ai-history and imports temporary chats.
  '019_ai_study_mode.sql'
];

const WORKSPACE_ID = randomUUID();
const USER_ID = randomUUID();
const MEMBER_ID = randomUUID();
const USER_EMAIL = 'fixture@example.test';

type JsonRecord = Record<string, any>;

interface ImportPayload {
  id: string;
  chat: {
    title: string;
    mode: string;
    studyMode?: boolean;
    messages: JsonRecord[];
    versions: Array<{ id: string; messages: JsonRecord[] }>;
  };
  images: Array<{ key: string; base64: string }>;
  files?: Array<{ id: string; name: string; base64: string }>;
}

async function loadMigration(fileName: string): Promise<string> {
  const sql = await readFile(new URL(`../migrations/${fileName}`, import.meta.url), 'utf8');
  return fileName === '001_initial.sql'
    ? sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
    : sql;
}

function readAssistantAssetId(transcript: any): string {
  const assistant = (transcript?.messages ?? []).find(
    (message: any) => message?.role === 'assistant' && message?.image?.assetId
  );
  assert.ok(assistant, 'expected the assistant image message in the transcript');
  return assistant.image.assetId as string;
}

function readUserFiles(message: any): any[] {
  const files = message?.files;
  assert.ok(Array.isArray(files), 'expected the user message to carry files');
  return files;
}

function readTranscriptUserFiles(transcript: any, label: string): any[] {
  const user = (transcript?.messages ?? []).find(
    (message: any) => message?.role === 'user' && Array.isArray(message?.files)
  );
  assert.ok(user, `expected the user file message in ${label}`);
  return readUserFiles(user);
}

function assertDurableUserFile(files: any[], placeholderId: string, label: string): string {
  assert.equal(files.length, 1, `expected exactly one file in ${label}`);
  const [file] = files;
  assert.match(file.id, UUID_PATTERN);
  assert.notEqual(file.id, placeholderId);
  assert.equal(file.name, 'notes.txt');
  assert.equal(file.size, TXT_SIZE);
  return file.id as string;
}

test('temporary chat image import is atomic and idempotent', async () => {
  const db = new PGlite();
  let server: PGLiteSocketServer | undefined;
  let app: FastifyInstance | undefined;
  let pool: { options: { max?: number }; end: () => Promise<void> } | undefined;
  let authenticatedUserId = USER_ID;

  try {
    for (const fileName of MIGRATION_FILES) {
      await db.exec(await loadMigration(fileName));
    }

    await db.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [
      WORKSPACE_ID,
      'Fixture Workspace'
    ]);
    await db.query(
      `INSERT INTO users (id, email, name, password_hash)
       VALUES ($1, $2, $3, $4)`,
      [USER_ID, USER_EMAIL, 'Fixture User', 'fixture-password-hash']
    );
    await db.exec(
      `ALTER TABLE ai_chats
         ADD CONSTRAINT ai_chats_forced_title_check
         CHECK (title <> 'forced' OR jsonb_array_length(messages) = 0)`
    );

    server = new PGLiteSocketServer({
      db,
      port: 0,
      host: '127.0.0.1',
      maxConnections: 4
    });
    await server.start();
    process.env.DATABASE_URL = socketUrl(server);

    pool = (await import('../src/core/db.js')).pool;
    pool.options.max = 1;

    app = Fastify();
    const deps = {
      authenticate: {
        preHandler: async (request: any) => {
          Object.assign(request, {
            user: {
              sub: authenticatedUserId,
              workspaceId: WORKSPACE_ID,
              email: USER_EMAIL
            }
          });
        }
      },
      rateLimit: () => async () => undefined
    };
    const { registerAiHistoryRoutes } = await import('../src/routes/ai-history.js');
    const { registerAiShareRoutes } = await import('../src/routes/ai-shares.js');
    registerAiHistoryRoutes(app, deps);
    registerAiShareRoutes(app, deps);
    await app.ready();

    const countRows = async (
      table: 'ai_chats' | 'ai_chat_assets' | 'ai_chat_files'
    ): Promise<number> => {
      const result = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${table}`
      );
      return result.rows[0].count;
    };

    const imageKey = randomUUID();
    const fileKey = randomUUID();
    const assistantMessage: JsonRecord = {
      id: 'a',
      role: 'assistant',
      content: '',
      kind: 'image',
      status: 'complete',
      imageAction: 'edit',
      image: { assetId: imageKey },
      imageEditReplay: { source: 'asset', id: imageKey }
    };
    const uploadReplayMessage: JsonRecord = {
      id: 'a-upload',
      role: 'assistant',
      content: '',
      kind: 'image',
      status: 'complete',
      imageAction: 'edit',
      image: { assetId: imageKey },
      imageEditReplay: { source: 'upload', id: fileKey, masked: true }
    };
    const draftRevisionIds = [randomUUID(), randomUUID()];
    const draftMessage: JsonRecord = {
      id: 'a-draft',
      role: 'assistant',
      content: 'I revised this draft twice.',
      status: 'complete',
      writingDraft: {
        title: 'Revised canvas draft',
        content: {
          schemaVersion: 1,
          doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Current draft' }] }] }
        },
        history: draftRevisionIds.map((id, index) => ({
          id,
          createdAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
          title: `Draft revision ${index + 1}`,
          content: {
            schemaVersion: 1,
            doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Revision ${index + 1}` }] }] }
          }
        }))
      }
    };
    const userMessage: JsonRecord = {
      id: 'p',
      role: 'user',
      content: 'Draw',
      files: [
        {
          id: fileKey,
          name: 'notes.txt',
          mimeType: 'text/plain',
          size: TXT_SIZE
        }
      ]
    };
    const createPayload = (title: string): ImportPayload => ({
      id: randomUUID(),
      chat: {
        title,
        mode: 'image',
        messages: [userMessage, assistantMessage, uploadReplayMessage, draftMessage],
        versions: [{ id: 'v1', messages: [userMessage, assistantMessage, uploadReplayMessage, draftMessage] }]
      },
      images: [{ key: imageKey, base64: PNG_BASE64 }],
      files: [{ id: fileKey, name: 'notes.txt', base64: TXT_BASE64 }]
    });

    const forced = await app.inject({
      method: 'POST',
      url: IMPORT_URL,
      payload: createPayload('forced')
    });
    assert.equal(forced.statusCode, 500);
    assert.equal(await countRows('ai_chats'), 0);
    assert.equal(await countRows('ai_chat_assets'), 0);
    assert.equal(await countRows('ai_chat_files'), 0);

    const payload = createPayload('Draw a dot');
    const created = await app.inject({ method: 'POST', url: IMPORT_URL, payload });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.includes(PNG_BASE64), false);
    assert.equal(created.body.includes(TXT_BASE64), false);
    assert.equal(created.body.includes('Temporary chat file fixture notes.'), false);

    const createdBody = created.json();
    const transcript = createdBody?.chat ?? createdBody;
    const durableAssetId = readAssistantAssetId(transcript);
    assert.match(durableAssetId, UUID_PATTERN);
    assert.equal(transcript.messages[1].imageEditReplay.id, durableAssetId);
    assert.equal(transcript.messages[2].imageEditReplay.source, 'upload');
    assert.deepEqual(transcript.messages[3].writingDraft.history.map((revision: JsonRecord) => revision.id), draftRevisionIds);
    assert.equal(transcript.messages[3].writingDraft.history[1].title, 'Draft revision 2');
    // A draft that never asked for Study Mode keeps the column's default.
    assert.equal(transcript.studyMode, false);

    const durableFileId = assertDurableUserFile(
      readTranscriptUserFiles(transcript, 'created chat'),
      fileKey,
      'created chat'
    );
    assert.equal(transcript.messages[2].imageEditReplay.id, durableFileId);
    assert.equal(transcript.messages[2].imageEditReplay.masked, true);

    const versionAssetIds = (transcript?.versions ?? []).flatMap((version: any) =>
      (version?.messages ?? [])
        .filter((message: any) => message?.role === 'assistant' && message?.image?.assetId)
        .map((message: any) => message.image.assetId)
    );
    assert.equal(versionAssetIds.length, 2);
    assert.deepEqual(versionAssetIds, [durableAssetId, durableAssetId]);

    assert.equal((transcript?.versions ?? []).length, 1);
    const versionFileId = assertDurableUserFile(
      readTranscriptUserFiles(transcript.versions[0], 'created version'),
      fileKey,
      'created version'
    );
    assert.equal(versionFileId, durableFileId);
    assert.deepEqual(transcript.versions[0].messages[3].writingDraft.history.map((revision: JsonRecord) => revision.id), draftRevisionIds);

    const malformedDraft = structuredClone(createPayload('Duplicate writing draft revisions'));
    const malformedMessage = malformedDraft.chat.messages[3]!;
    malformedMessage.writingDraft.history[1].id = malformedMessage.writingDraft.history[0].id;
    const rejectedDraft = await app.inject({ method: 'POST', url: IMPORT_URL, payload: malformedDraft });
    assert.equal(rejectedDraft.statusCode, 400);

    const persistedAsset = await db.query<{ id: string }>(
      'SELECT id FROM ai_chat_assets WHERE id = $1',
      [durableAssetId]
    );
    assert.equal(persistedAsset.rows.length, 1);

    const persistedFiles = await db.query<{ id: string }>(
      'SELECT id FROM ai_chat_files WHERE id = $1',
      [durableFileId]
    );
    assert.equal(persistedFiles.rows.length, 1);

    assert.equal(await countRows('ai_chats'), 1);
    assert.equal(await countRows('ai_chat_assets'), 1);
    assert.equal(await countRows('ai_chat_files'), 1);

    const chatId = createdBody?.chat?.id;
    assert.match(chatId, UUID_PATTERN);
    const search = await app.inject({ method: 'GET', url: '/api/v1/ai/chats/search?q=Draw' });
    assert.equal(search.statusCode, 200);
    assert.equal(search.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(search.json()), ['hits']);
    assert.deepEqual(search.json().hits[0], {
      id: chatId,
      title: 'Draw a dot',
      archived: false,
      updatedAt: transcript.updatedAt,
      projectId: null,
      projectName: null,
      match: { messageId: 'p', before: '', text: 'Draw', after: '' }
    });
    const recent = await app.inject({ method: 'GET', url: '/api/v1/ai/chats/search?q=' });
    assert.equal(recent.statusCode, 200);
    assert.equal(recent.json().hits[0].match, null);
    const shareCreated = await app.inject({
      method: 'POST',
      url: `/api/v1/ai/chats/${chatId}/shares`
    });
    assert.equal(shareCreated.statusCode, 201);
    const shareToken = shareCreated.json()?.share?.token;
    assert.match(shareToken, /^[A-Za-z0-9_-]{32}$/);
    const publicChat = await app.inject({ method: 'GET', url: `/api/v1/shared/ai/${shareToken}` });
    assert.equal(publicChat.statusCode, 200);
    assert.equal(publicChat.body.includes('writingDraft'), false);
    assert.equal(publicChat.body.includes('Draft revision'), false);

    const sharedAsset = await app.inject({
      method: 'GET',
      url: `/api/v1/shared/ai/${shareToken}/assets/${durableAssetId}`
    });
    assert.equal(sharedAsset.statusCode, 200);
    assert.equal(sharedAsset.headers['content-type'], 'image/png');
    assert.deepEqual(sharedAsset.rawPayload, Buffer.from(PNG_BASE64, 'base64'));

    const unrelatedAsset = await app.inject({
      method: 'GET',
      url: `/api/v1/shared/ai/${shareToken}/assets/${randomUUID()}`
    });
    assert.equal(unrelatedAsset.statusCode, 404);

    const sharedProjectId = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, $4)`,
      [MEMBER_ID, 'member@example.test', 'Fixture Member', 'fixture-password-hash']
    );
    await db.query('INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1, $2, $3)', [
      WORKSPACE_ID, MEMBER_ID, 'member'
    ]);
    await db.query(
      `INSERT INTO ai_projects (id, workspace_id, user_id, name, is_shared, memory_mode)
       VALUES ($1, $2, $3, $4, true, 'project-only')`,
      [sharedProjectId, WORKSPACE_ID, USER_ID, 'Shared draft fixture']
    );
    await db.query(
      `INSERT INTO ai_project_members (project_id, workspace_id, user_id, role)
       VALUES ($1, $2, $3, 'chat')`,
      [sharedProjectId, WORKSPACE_ID, MEMBER_ID]
    );
    await db.query('UPDATE ai_chats SET project_id = $2 WHERE id = $1', [transcript.id, sharedProjectId]);
    const sharedAccess = await db.query<{ role: string }>(
      'SELECT role FROM ai_project_access WHERE project_id = $1 AND user_id = $2',
      [sharedProjectId, MEMBER_ID]
    );
    assert.deepEqual(sharedAccess.rows, [{ role: 'chat' }]);
    authenticatedUserId = MEMBER_ID;
    const memberChat = await app.inject({ method: 'GET', url: `/api/v1/ai/chats/${transcript.id}` });
    assert.equal(memberChat.statusCode, 200, memberChat.body);
    assert.equal(memberChat.json().chat.owned, false);
    assert.equal(memberChat.json().chat.messages[3].writingDraft.title, 'Revised canvas draft');
    assert.equal('history' in memberChat.json().chat.messages[3].writingDraft, false);
    authenticatedUserId = USER_ID;

    const retried = await app.inject({ method: 'POST', url: IMPORT_URL, payload });
    assert.equal(retried.statusCode, 200);
    assert.equal(retried.body.includes(PNG_BASE64), false);
    assert.equal(retried.body.includes(TXT_BASE64), false);
    assert.equal(retried.body.includes('Temporary chat file fixture notes.'), false);

    const retriedBody = retried.json();
    const retriedTranscript = retriedBody?.chat ?? retriedBody;
    assert.equal(readAssistantAssetId(retriedTranscript), durableAssetId);
    assert.deepEqual(retriedTranscript.messages[3].writingDraft.history.map((revision: JsonRecord) => revision.id), draftRevisionIds);
    const retriedFileId = assertDurableUserFile(
      readTranscriptUserFiles(retriedTranscript, 'retried chat'),
      fileKey,
      'retried chat'
    );
    assert.equal(retriedFileId, durableFileId);
    assert.equal(await countRows('ai_chats'), 1);
    assert.equal(await countRows('ai_chat_assets'), 1);
    assert.equal(await countRows('ai_chat_files'), 1);

    const visibleGallery = await app.inject({
      method: 'GET',
      url: '/api/v1/ai/chats/images'
    });
    assert.equal(visibleGallery.statusCode, 200);
    assert.deepEqual(
      visibleGallery.json().items.map((item: any) => item.image.assetId),
      [durableAssetId]
    );

    const visibilityUrl = `/api/v1/ai/chats/images/${durableAssetId}/visibility`;
    const hiddenOnce = await app.inject({
      method: 'PUT',
      url: visibilityUrl,
      payload: { hidden: true }
    });
    assert.equal(hiddenOnce.statusCode, 200);
    assert.deepEqual(hiddenOnce.json(), { hidden: true });
    const hiddenTwice = await app.inject({
      method: 'PUT',
      url: visibilityUrl,
      payload: { hidden: true }
    });
    assert.equal(hiddenTwice.statusCode, 200);
    assert.deepEqual(hiddenTwice.json(), { hidden: true });

    const hiddenVisibleGallery = await app.inject({
      method: 'GET',
      url: '/api/v1/ai/chats/images'
    });
    assert.equal(hiddenVisibleGallery.statusCode, 200);
    assert.deepEqual(hiddenVisibleGallery.json().items, []);

    const hiddenGallery = await app.inject({
      method: 'GET',
      url: '/api/v1/ai/chats/images?hidden=true'
    });
    assert.equal(hiddenGallery.statusCode, 200);
    assert.deepEqual(
      hiddenGallery.json().items.map((item: any) => item.image.assetId),
      [durableAssetId]
    );

    const originalAsset = await app.inject({
      method: 'GET',
      url: `/api/v1/ai/chats/assets/${durableAssetId}`
    });
    assert.equal(originalAsset.statusCode, 200);
    assert.equal(originalAsset.headers['content-type'], 'image/png');
    assert.deepEqual(originalAsset.rawPayload, Buffer.from(PNG_BASE64, 'base64'));
    assert.equal(await countRows('ai_chat_assets'), 1);

    const restored = await app.inject({
      method: 'PUT',
      url: visibilityUrl,
      payload: { hidden: false }
    });
    assert.equal(restored.statusCode, 200);
    assert.deepEqual(restored.json(), { hidden: false });

    const restoredGallery = await app.inject({
      method: 'GET',
      url: '/api/v1/ai/chats/images'
    });
    assert.equal(restoredGallery.statusCode, 200);
    assert.deepEqual(
      restoredGallery.json().items.map((item: any) => item.image.assetId),
      [durableAssetId]
    );

    // Study Mode is a chat-level flag on `ai_chats.study_mode`, not a message
    // field, so a temporary draft that was a study session has to round-trip it
    // through the import path. Keep it on a text chat: the AI route only allows
    // Study Mode for text answers.
    const studyFileKey = randomUUID();
    const studyPayload: ImportPayload = {
      id: randomUUID(),
      chat: {
        title: 'Study session',
        mode: 'chat',
        studyMode: true,
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: 'Explain entropy',
            files: [
              {
                id: studyFileKey,
                name: 'notes.txt',
                mimeType: 'text/plain',
                size: TXT_SIZE
              }
            ]
          }
        ],
        versions: []
      },
      images: [],
      files: [{ id: studyFileKey, name: 'notes.txt', base64: TXT_BASE64 }]
    };

    const studyCreated = await app.inject({ method: 'POST', url: IMPORT_URL, payload: studyPayload });
    assert.equal(studyCreated.statusCode, 201);
    const studyChat = studyCreated.json().chat;
    assert.equal(studyChat.studyMode, true);
    assert.match(studyChat.id, UUID_PATTERN);

    const studyDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/ai/chats/${studyChat.id}`
    });
    assert.equal(studyDetail.statusCode, 200);
    assert.equal(studyDetail.json().chat.studyMode, true);

    // A retried import (lost response) returns the existing row, and that row
    // already carries the flag rather than being reset.
    const studyRetried = await app.inject({ method: 'POST', url: IMPORT_URL, payload: studyPayload });
    assert.equal(studyRetried.statusCode, 200);
    assert.equal(studyRetried.json().chat.id, studyChat.id);
    assert.equal(studyRetried.json().chat.studyMode, true);

    // An older client does not know about Study Mode and omits it on save; the
    // PUT must keep the stored value instead of silently turning it off.
    const studySave = studyDetail.json().chat;
    const olderAppSave = await app.inject({
      method: 'PUT',
      url: `/api/v1/ai/chats/${studyChat.id}`,
      payload: {
        version: studySave.version,
        title: studySave.title,
        archived: studySave.archived,
        mode: studySave.mode,
        messages: studySave.messages,
        versions: studySave.versions
      }
    });
    assert.equal(olderAppSave.statusCode, 200);
    assert.equal(olderAppSave.json().chat.studyMode, true);

    const studyDetailAfterSave = await app.inject({
      method: 'GET',
      url: `/api/v1/ai/chats/${studyChat.id}`
    });
    assert.equal(studyDetailAfterSave.statusCode, 200);
    assert.equal(studyDetailAfterSave.json().chat.studyMode, true);

    // Blank/absent global-search queries are ongoing-chat suggestions only;
    // a phrase query still searches the caller's own archived history.
    await db.query('UPDATE ai_chats SET archived = true WHERE id = $1', [chatId]);
    const blankAfterArchive = await app.inject({ method: 'GET', url: '/api/v1/ai/chats/search?q=' });
    assert.equal(blankAfterArchive.statusCode, 200);
    assert.equal(blankAfterArchive.json().hits.some((hit: any) => hit.id === chatId), false);
    const absentAfterArchive = await app.inject({ method: 'GET', url: '/api/v1/ai/chats/search' });
    assert.equal(absentAfterArchive.statusCode, 200);
    assert.equal(absentAfterArchive.json().hits.some((hit: any) => hit.id === chatId), false);
    const archivedSearch = await app.inject({ method: 'GET', url: '/api/v1/ai/chats/search?q=Draw' });
    assert.equal(archivedSearch.statusCode, 200);
    assert.equal(archivedSearch.json().hits.some((hit: any) => hit.id === chatId && hit.archived), true);
  } finally {
    await app?.close();
    await pool?.end();
    await server?.stop();
    await db.close();
  }
});
