import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

import { socketUrl } from './socket-url.js';

const MIGRATION_FILES = [
  '001_initial.sql',
  '009_ai_chat_history.sql',
  '011_ai_personalization.sql',
  '015_ai_projects.sql',
  '017_ai_project_memory.sql',
  '018_ai_project_members.sql',
  '022_ai_personal_history.sql',
  '024_ai_automatic_memory.sql',
  '025_ai_project_memory_timeline.sql',
  '026_ai_memory_enhancements.sql',
];

const QUERY = 'zebraphrase';
const UNRELATED_QUERY = 'magnetofuzz';

// Live regression: this unrelated question shares only the ordinary colour
// bigram "蓝色" with the 青鹭航道 conversation, which mentions it once in an
// assistant answer. One incidental same-language overlap is not recall.
const INCIDENTAL_HAN_QUERY = '无关问题，天空为什么是蓝色';
const HAN_TOPIC = '青鹭';
const HAN_TITLE = `${HAN_TOPIC}航道配色方案`;
const HAN_QUESTION = `${HAN_TOPIC}航道的主题色应该怎么定？`;
const HAN_ANSWER = `${HAN_TOPIC}航道的主色调用蓝色，配合暖白和深灰，整体更稳重。`;
const HAN_ANSWER_MARKER = 'HAN-ADJACENT-ANSWER';

// A distinctive alphanumeric identifier: it contains a digit and is at least
// four ASCII characters long, so it retrieves on its own even inside a longer
// query whose other terms do not match.
const ID_CHAT_TITLE = 'Deploy checklist';
const ID_TOKEN = 'k7x2';
const ID_ANSWER = `The pinned build is ${ID_TOKEN} (see notes).`;
const ID_QUERY = `where is ${ID_TOKEN} recorded`;

const WORKSPACE_ID = randomUUID();
const USER_ID = randomUUID();
const OTHER_USER_ID = randomUUID();
const PROJECT_ID = randomUUID();
const OTHER_PROJECT_ID = randomUUID();
const OTHER_USER_PROJECT_ID = randomUUID();
const CURRENT_CHAT_ID = randomUUID();
const PROJECT_ONLY_ID = randomUUID();
const SHARED_PROJECT_ID = randomUUID();

const ADJACENT_ANSWER_MARKER = 'ORCHID-ADJACENT-ANSWER';
const CURRENT_CHAT_MARKER = 'CURRENT-CHAT-LEAK';
const ARCHIVED_CHAT_MARKER = 'ARCHIVED-CHAT-LEAK';
const OTHER_PROJECT_MARKER = 'OTHER-PROJECT-LEAK';
const OTHER_USER_MARKER = 'OTHER-USER-LEAK';
const STOPPED_CHAT_MARKER = 'STOPPED-CHAT-LEAK';

async function loadMigration(fileName: string): Promise<string> {
  const sql = await readFile(new URL(`../migrations/${fileName}`, import.meta.url), 'utf8');
  return fileName === '001_initial.sql'
    ? sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
    : sql;
}

function textTurn(role: 'user' | 'assistant', content: string, status = 'complete') {
  return { id: randomUUID(), role, content, status };
}

async function seedChat(
  db: PGlite,
  input: {
    id?: string;
    workspaceId: string;
    userId: string;
    projectId: string | null;
    title: string;
    archived?: boolean;
    createdAt?: string;
    messages: unknown[];
  }
): Promise<string> {
  const id = input.id ?? randomUUID();
  await db.query(
    `INSERT INTO ai_chats (id, workspace_id, user_id, project_id, title, archived, messages, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, coalesce($8::timestamptz, now()))`,
    [
      id,
      input.workspaceId,
      input.userId,
      input.projectId,
      input.title,
      input.archived ?? false,
      JSON.stringify(input.messages),
      input.createdAt ?? null,
    ]
  );
  return id;
}

test('project memory recall is isolated across conversations, projects and users, and needs a real query signal', async () => {
  const db = new PGlite();
  let server: PGLiteSocketServer | undefined;
  let pool: { options: { max?: number }; end: () => Promise<void> } | undefined;

  try {
    for (const fileName of MIGRATION_FILES) {
      await db.exec(await loadMigration(fileName));
    }

    await db.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [
      WORKSPACE_ID,
      'Memory Fixture Workspace'
    ]);
    await db.query(
      `INSERT INTO users (id, email, name, password_hash)
       VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
      [
        USER_ID,
        'memory-owner@example.test',
        'Memory Owner',
        'fixture-password-hash',
        OTHER_USER_ID,
        'memory-other@example.test',
        'Memory Other',
        'fixture-password-hash'
      ]
    );
    await db.query(
      `INSERT INTO ai_projects (id, workspace_id, user_id, name, memory_mode, is_shared)
       VALUES ($1, $2, $3, $4, 'default', false),
              ($5, $2, $3, $6, 'default', false),
              ($7, $2, $8, $9, 'default', false),
              ($10, $2, $3, 'Project Only', 'project-only', false),
              ($11, $2, $3, 'Shared Project', 'project-only', true)`,
      [
        PROJECT_ID,
        WORKSPACE_ID,
        USER_ID,
        'Fixture Project',
        OTHER_PROJECT_ID,
        'Other Project',
        OTHER_USER_PROJECT_ID,
        OTHER_USER_ID,
        'Other User Project',
        PROJECT_ONLY_ID,
        SHARED_PROJECT_ID
      ]
    );

    // The one chat that must be recalled: a matching question in the current
    // project and user, whose adjacent answer carries a marker absent from the
    // query. The answer is what proves adjacency is preserved.
    await seedChat(db, {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      title: `Notes about ${QUERY}`,
      messages: [
        textTurn('user', `Where did we record the ${QUERY} calibration?`),
        textTurn('assistant', `The ${QUERY} calibration answer is ${ADJACENT_ANSWER_MARKER}.`)
      ]
    });

    // Matching content that must never be recalled, each isolated by exactly
    // one filter the query applies.
    await seedChat(db, {
      id: CURRENT_CHAT_ID,
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      title: `Current ${QUERY} chat`,
      messages: [
        textTurn('user', `Current ${QUERY} question.`),
        textTurn('assistant', `Current ${QUERY} answer is ${CURRENT_CHAT_MARKER}.`)
      ]
    });
    await seedChat(db, {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      title: `Archived ${QUERY} chat`,
      archived: true,
      messages: [
        textTurn('user', `Archived ${QUERY} question.`),
        textTurn('assistant', `Archived ${QUERY} answer is ${ARCHIVED_CHAT_MARKER}.`)
      ]
    });
    await seedChat(db, {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: OTHER_PROJECT_ID,
      title: `Other project ${QUERY} chat`,
      messages: [
        textTurn('user', `Other project ${QUERY} question.`),
        textTurn('assistant', `Other project ${QUERY} answer is ${OTHER_PROJECT_MARKER}.`)
      ]
    });
    await seedChat(db, {
      workspaceId: WORKSPACE_ID,
      userId: OTHER_USER_ID,
      projectId: OTHER_USER_PROJECT_ID,
      title: `Other user ${QUERY} chat`,
      messages: [
        textTurn('user', `Other user ${QUERY} question.`),
        textTurn('assistant', `Other user ${QUERY} answer is ${OTHER_USER_MARKER}.`)
      ]
    });
    // A settled conversation in the same project and user that shares one
    // ordinary Han bigram ("蓝色") with the incidental query below. The overlap
    // lives in the assistant answer, which is exactly where a single common
    // term is most likely to appear without the chats being related.
    await seedChat(db, {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      title: HAN_TITLE,
      messages: [
        textTurn('user', HAN_QUESTION),
        textTurn('assistant', `${HAN_ANSWER}${HAN_ANSWER_MARKER}`)
      ]
    });

    // A settled chat whose only distinguishing signal is a short alphanumeric
    // identifier. Nothing else in the query matches it.
    await seedChat(db, {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      title: ID_CHAT_TITLE,
      messages: [
        textTurn('user', 'Which build should we pin for the release?'),
        textTurn('assistant', ID_ANSWER)
      ]
    });

    // A chat with no settled assistant turn is not settled memory at all, so
    // neither the question nor the stopped answer may be recalled.
    await seedChat(db, {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      title: `Stopped ${QUERY} chat`,
      messages: [
        textTurn('user', `Stopped ${QUERY} question.`),
        textTurn('assistant', `Stopped ${QUERY} answer is ${STOPPED_CHAT_MARKER}.`, 'stopped')
      ]
    });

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
    const { loadAiProjectMemory, loadAiProjectMemoryCandidates, canUseAiCrossChatMemory, isAiMemoryResumptionRequest, loadLatestSettledAiMemory } = await import('../src/domain/ai-project-memory.js');
    assert.equal(isAiMemoryResumptionRequest('继续上次的对话'), true)
    assert.equal(isAiMemoryResumptionRequest('接着上次聊'), true)
    assert.equal(isAiMemoryResumptionRequest("let's pick up where we left off"), true)
    assert.equal(isAiMemoryResumptionRequest('继续上次聊的。'), true)
    assert.equal(isAiMemoryResumptionRequest('把“继续上次的对话”翻译成英语'), false)
    assert.equal(isAiMemoryResumptionRequest('继续上次的对话，专门谈预算'), false)
    assert.equal(isAiMemoryResumptionRequest('What is the weather today?'), false)
    const enabled = { personalized: true, memoryEnabled: true, historyEnabled: true }
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'project', memoryMode: 'project-only' }), true)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'project', memoryMode: 'default' }), true)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'project', memoryMode: 'off' }), false)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'personal', memoryMode: 'default' }), true)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'personal', memoryMode: 'project-only' }), false)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'personal', shared: true }), false)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'project', memoryMode: 'default', historyEnabled: false }), false)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'project', memoryMode: 'default', memoryEnabled: false }), false)
    assert.equal(canUseAiCrossChatMemory({ ...enabled, scope: 'project', memoryMode: 'default', personalized: false }), false)

    const entries = await loadAiProjectMemory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: QUERY
    });

    assert.equal(entries.length, 1, 'only the settled in-project prior chat is recalled');
    assert.equal(entries[0].name, `Notes about ${QUERY}`);
    assert.match(entries[0].text, new RegExp(ADJACENT_ANSWER_MARKER));

    const candidates = await loadAiProjectMemoryCandidates({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
    });
    assert.ok(candidates.length > 0);
    assert.ok(candidates.every(candidate => candidate.text.length <= 1200));
    assert.ok(candidates.every(candidate => !candidate.text.startsWith('Assistant:')));
    assert.ok(candidates.every(candidate => candidate.chatId !== CURRENT_CHAT_ID));
    assert.ok(candidates.every(candidate => Number.isInteger(candidate.turnIndex)));
    assert.deepEqual(
      await loadAiProjectMemoryCandidates({
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        projectId: OTHER_USER_PROJECT_ID,
      }),
      [],
      'unknown project access produces no synthesis candidates',
    );

    const timelineProject = randomUUID();
    await db.query(
      `INSERT INTO ai_projects (id, workspace_id, user_id, name, memory_mode)
       VALUES ($1, $2, $3, 'Memory timeline', 'project-only')`,
      [timelineProject, WORKSPACE_ID, USER_ID],
    );
    const timeline = { workspaceId: WORKSPACE_ID, userId: USER_ID, projectId: timelineProject };
    const earlier = 'The confirmed delivery day is Wednesday.';
    const correction = 'The delivery day moved to Thursday.';
    const accessNote = 'Project access information is on the dashboard.';
    const firstTurns = [textTurn('user', earlier), textTurn('assistant', 'Recorded.')];
    const oldChat = await seedChat(db, {
      ...timeline, title: 'Old schedule', createdAt: '2025-01-01T00:00:00Z', messages: firstTurns,
    });
    await seedChat(db, {
      ...timeline, title: 'New schedule', createdAt: '2025-01-02T00:00:00Z',
      messages: [textTurn('user', correction), textTurn('assistant', 'Recorded.')],
    });
    const timelineTexts = async () => (await loadAiProjectMemoryCandidates(timeline)).map(({ text }) => text);

    await db.query(`UPDATE ai_chats SET title = 'Archived decision notes', updated_at = now() WHERE id = $1`, [oldChat]);
    assert.deepEqual(await timelineTexts(), [correction, earlier]);
    await db.query(
      `UPDATE ai_chats SET messages = $2::jsonb, updated_at = now() WHERE id = $1`,
      [oldChat, JSON.stringify([...firstTurns, textTurn('user', accessNote), textTurn('assistant', 'Noted.')])],
    );
    assert.deepEqual(await timelineTexts(), [accessNote, correction, earlier]);

    const reedited = 'The delivery day is now Friday.';
    await db.query(
      `UPDATE ai_chats SET messages = $2::jsonb, updated_at = now() WHERE id = $1`,
      [oldChat, JSON.stringify([{ ...firstTurns[0], content: reedited }, firstTurns[1]])],
    );
    assert.deepEqual(await timelineTexts(), [reedited, correction]);

    const recalled = entries.map((entry) => `${entry.name}\n${entry.text}`).join('\n');
    for (const marker of [
      CURRENT_CHAT_MARKER,
      ARCHIVED_CHAT_MARKER,
      OTHER_PROJECT_MARKER,
      OTHER_USER_MARKER,
      STOPPED_CHAT_MARKER,
      HAN_ANSWER_MARKER
    ]) {
      assert.equal(recalled.includes(marker), false, `${marker} must not be recalled`);
    }

    const unrelated = await loadAiProjectMemory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: UNRELATED_QUERY
    });
    assert.deepEqual(unrelated, []);

    // Permanent regression for the live miss: a long unrelated question that
    // overlaps a stored answer by exactly one common Han bigram must recall
    // nothing at all, not even a low-scored fallback row.
    const incidental = await loadAiProjectMemory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: INCIDENTAL_HAN_QUERY
    });
    assert.deepEqual(incidental, [], 'one incidental Han overlap must not recall a chat');

    // A term that matches both the title and the body is still one term, so a
    // two-term query with one shared term and no other signal stays silent.
    const deduped = await loadAiProjectMemory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: `${HAN_TOPIC} recorded`
    });
    assert.deepEqual(deduped, [], 'one term in both title and body counts once');

    // A short unique topic token still retrieves the conversation on its own,
    // and recalling the matching user question keeps its paired answer.
    const byTopic = await loadAiProjectMemory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: HAN_TOPIC
    });
    assert.equal(byTopic.length, 1, 'a single distinctive Han token still recalls');
    assert.equal(byTopic[0].name, HAN_TITLE);
    assert.match(byTopic[0].text, /User: /, 'the paired question is included');
    assert.match(byTopic[0].text, /Assistant: /, 'the paired answer is included');
    assert.ok(
      byTopic[0].text.includes(HAN_ANSWER_MARKER),
      'the answer paired with the matching question is recalled'
    );

    // A matched distinctive identifier retrieves even when every other term in
    // the longer query is unrelated.
    const byIdentifier = await loadAiProjectMemory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: ID_QUERY
    });
    assert.equal(byIdentifier.length, 1, 'a distinctive matched identifier still recalls');
    assert.equal(byIdentifier[0].name, ID_CHAT_TITLE);
    assert.ok(byIdentifier[0].text.includes(ID_TOKEN), 'the identifier answer is recalled');

    for (const title of ['Launch budget owners A', 'Launch budget owners B', 'Launch budget owners C']) {
      await seedChat(db, {
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        projectId: PROJECT_ID,
        title,
        messages: [textTurn('user', 'Discuss the launch budget owners.'), textTurn('assistant', 'The launch budget owners have met.')],
      })
    }
    const despiteGenericMatches = await loadAiProjectMemory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: `Where is ${ID_TOKEN} recorded in launch budget owners?`,
    })
    assert.equal(despiteGenericMatches[0]?.name, ID_CHAT_TITLE, 'the exact identifier ranks before newer generic matches')

    const historyQuery = 'lilacvault'
    const markers = {
      unassigned: 'UNASSIGNED-HISTORY-ALLOWED',
      privateProject: 'PRIVATE-PROJECT-HISTORY-ALLOWED',
      excludedProject: 'CURRENT-PROJECT-HISTORY-LEAK',
      projectOnly: 'PROJECT-ONLY-HISTORY-LEAK',
      shared: 'SHARED-HISTORY-LEAK',
      otherUser: 'OTHER-USER-HISTORY-LEAK',
      archived: 'ARCHIVED-HISTORY-LEAK',
    }
    const matchingTurns = (marker: string) => [
      textTurn('user', `Tell me about ${historyQuery}.`),
      textTurn('assistant', `History answer ${marker}.`),
    ]
    await seedChat(db, {
      workspaceId: WORKSPACE_ID, userId: USER_ID, projectId: null,
      title: `Unassigned ${historyQuery}`, messages: matchingTurns(markers.unassigned),
    })
    await seedChat(db, {
      workspaceId: WORKSPACE_ID, userId: USER_ID, projectId: OTHER_PROJECT_ID,
      title: `Private project ${historyQuery}`, messages: matchingTurns(markers.privateProject),
    })
    await seedChat(db, {
      workspaceId: WORKSPACE_ID, userId: USER_ID, projectId: PROJECT_ID,
      title: `Current project ${historyQuery}`, messages: matchingTurns(markers.excludedProject),
    })
    await seedChat(db, {
      workspaceId: WORKSPACE_ID, userId: USER_ID, projectId: PROJECT_ONLY_ID,
      title: `Project only ${historyQuery}`, messages: matchingTurns(markers.projectOnly),
    })
    await seedChat(db, {
      workspaceId: WORKSPACE_ID, userId: USER_ID, projectId: SHARED_PROJECT_ID,
      title: `Shared ${historyQuery}`, messages: matchingTurns(markers.shared),
    })
    await seedChat(db, {
      workspaceId: WORKSPACE_ID, userId: OTHER_USER_ID, projectId: OTHER_USER_PROJECT_ID,
      title: `Other user ${historyQuery}`, messages: matchingTurns(markers.otherUser),
    })
    await seedChat(db, {
      workspaceId: WORKSPACE_ID, userId: USER_ID, projectId: null,
      title: `Archived ${historyQuery}`, archived: true, messages: matchingTurns(markers.archived),
    })

    const { loadAiPersonalHistory } = await import('../src/domain/ai-project-memory.js')
    const fullHistory = await loadAiPersonalHistory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: historyQuery,
    })
    const fullHistoryText = fullHistory.map((entry) => `${entry.name}\n${entry.text}`).join('\n')
    assert.equal(fullHistory.length, 3, 'omitting the project exclusion keeps unassigned and all eligible private projects')
    assert.ok(fullHistoryText.includes(markers.unassigned), 'unassigned history is eligible when no project is excluded')
    assert.ok(fullHistoryText.includes(markers.privateProject))
    assert.ok(fullHistoryText.includes(markers.excludedProject))

    const history = await loadAiPersonalHistory({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      excludeChatId: CURRENT_CHAT_ID,
      excludeProjectId: PROJECT_ID,
      query: historyQuery,
    })
    const historyText = history.map((entry) => `${entry.name}\n${entry.text}`).join('\n')
    assert.equal(history.length, 2)
    assert.ok(historyText.includes(markers.unassigned))
    assert.ok(historyText.includes(markers.privateProject))
    for (const marker of [markers.excludedProject, markers.projectOnly, markers.shared, markers.otherUser, markers.archived]) {
      assert.equal(historyText.includes(marker), false, `${marker} must not be recalled`)
    }

    const latestInput = {
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      excludeChatId: CURRENT_CHAT_ID,
      query: '继续上次的对话',
    }
    const previousInProject = await loadLatestSettledAiMemory({ ...latestInput, projectId: PROJECT_ONLY_ID })
    assert.equal(previousInProject.length, 1)
    assert.ok(previousInProject[0]?.text.includes(markers.projectOnly))
    assert.ok(previousInProject[0]?.text.startsWith('User:'))
    const previousPersonal = await loadLatestSettledAiMemory({ ...latestInput, excludeProjectId: PROJECT_ID })
    assert.equal(previousPersonal.length, 1)
    assert.ok([markers.privateProject, markers.unassigned].some(marker => previousPersonal[0]?.text.includes(marker)))
    assert.deepEqual(await loadLatestSettledAiMemory({ ...latestInput, projectId: OTHER_USER_PROJECT_ID }), [])

    const { saveAiPersonalization, loadAiPersonalization, loadAiPersonalizationPreferences } = await import('../src/domain/ai-personalization.js')
    const optedIn = await saveAiPersonalization({
      workspaceId: WORKSPACE_ID, userId: USER_ID, instructions: '', memoryEnabled: true, historyEnabled: true,
    })
    assert.equal(optedIn.historyEnabled, true)
    assert.deepEqual(
      await loadAiPersonalizationPreferences({ workspaceId: WORKSPACE_ID, userId: USER_ID }),
      { memoryEnabled: true, historyEnabled: true },
      'the scope gate can read only opt-in flags without loading memory text',
    )
    const legacyUpdate = await saveAiPersonalization({
      workspaceId: WORKSPACE_ID, userId: USER_ID, instructions: 'legacy client', memoryEnabled: true,
    })
    assert.equal(legacyUpdate.historyEnabled, true, 'omitting the new preference preserves its value')
    const disabled = await saveAiPersonalization({
      workspaceId: WORKSPACE_ID, userId: USER_ID, instructions: '', memoryEnabled: false,
    })
    assert.equal(disabled.historyEnabled, false, 'disabling saved memory also disables history')
    const legacyDefault = await loadAiPersonalization({ workspaceId: WORKSPACE_ID, userId: OTHER_USER_ID })
    assert.equal(legacyDefault.historyEnabled, false, 'untouched accounts default to history off')

    const { createAiMemory, forgetAiMemory, rememberAiMemory } = await import('../src/domain/ai-personalization.js')
    const explicitMemory = { workspaceId: WORKSPACE_ID, userId: USER_ID, text: 'Prefer diagrams first.' }
    const otherMemory = { ...explicitMemory, userId: OTHER_USER_ID }
    assert.equal(await rememberAiMemory(explicitMemory), 'disabled')
    await saveAiPersonalization({ ...explicitMemory, instructions: '', memoryEnabled: true })
    assert.deepEqual((await Promise.all([
      rememberAiMemory(explicitMemory), rememberAiMemory(explicitMemory),
    ])).sort(), ['already-saved', 'saved'])
    assert.ok(await createAiMemory(explicitMemory), 'settings may contain an earlier duplicate')
    assert.ok(await createAiMemory(otherMemory), 'another account may save the identical fact')
    assert.equal(await forgetAiMemory({ ...explicitMemory, text: 'Prefer diagrams' }), false)
    await saveAiPersonalization({ ...explicitMemory, instructions: '', memoryEnabled: false })
    assert.equal(await forgetAiMemory(explicitMemory), true)
    assert.equal((await loadAiPersonalization(explicitMemory)).memories.length, 0)
    assert.ok((await loadAiPersonalization(otherMemory)).memories.some(memory => memory.text === explicitMemory.text))

    const {
      applyAiAutoSyncAccountMemories,
      applyAiAutomaticMemories,
      applyAiAutomaticMemoriesDetailed,
      applyAiMemoryConsolidation,
      clearAiMemories,
      deleteAiMemory,
      loadAiAutoMemoryOptIn,
      updateAiMemory,
    } = await import('../src/domain/ai-personalization.js')
    const owner = { workspaceId: WORKSPACE_ID, userId: USER_ID }
    const automatic = await saveAiPersonalization({ ...owner, instructions: '', memoryEnabled: true, autoMemoryEnabled: true })
    assert.equal(automatic.autoMemoryEnabled, true)
    const legacyAutomatic = await saveAiPersonalization({ ...owner, instructions: '', memoryEnabled: true })
    assert.equal(legacyAutomatic.autoMemoryEnabled, true)
    const applyFormat = (text: string, observedAt: Date, memoryRevision = legacyAutomatic.memoryRevision) =>
      applyAiAutomaticMemories({ ...owner, memoryRevision, observedAt, changes: [{ slot: 'format', text }] })
    assert.equal(await applyFormat('I prefer tables.', new Date('2026-01-02')), 1)
    assert.equal(await applyFormat('I prefer bullets.', new Date('2026-01-04')), 1)
    assert.equal(await applyFormat('I prefer prose.', new Date('2026-01-03')), 0)
    const [latestAutomatic] = (await loadAiPersonalization(owner)).memories
    assert.equal(latestAutomatic?.text, 'I prefer bullets.')
    assert.ok(latestAutomatic?.id)
    assert.equal(await deleteAiMemory({ ...owner, memoryId: latestAutomatic.id }), true)
    assert.equal(await applyFormat('I prefer prose.', new Date('2026-01-05')), 0)
    assert.deepEqual((await loadAiPersonalization(owner)).memories, [])

    // Detailed automatic apply + edit + pin + revision fence + bulk clear.
    const fresh = await saveAiPersonalization({ ...owner, instructions: '', memoryEnabled: true, autoMemoryEnabled: true })
    const detailed = await applyAiAutomaticMemoriesDetailed({
      ...owner,
      memoryRevision: fresh.memoryRevision,
      observedAt: new Date('2026-02-01'),
      changes: [{ slot: 'language', text: '我通常用中文回答' }],
    })
    assert.deepEqual(detailed, [{ slot: 'language', text: '我通常用中文回答' }])
    const manualCreated = await createAiMemory({ ...owner, text: '我偏好先看结论。' })
    assert.ok(manualCreated)
    const edited = await updateAiMemory({ ...owner, memoryId: manualCreated.id, text: '我偏好先看结论再看细节。', pinned: true })
    assert.equal(edited?.text, '我偏好先看结论再看细节。')
    assert.equal(edited?.pinned, true)
    // Editing bumped memoryRevision, so a stale extraction with the old revision is ignored.
    assert.equal(
      await applyAiAutomaticMemories({
        ...owner,
        memoryRevision: fresh.memoryRevision,
        observedAt: new Date('2026-02-05'),
        changes: [{ slot: 'tone', text: '我通常喜欢严肃语气' }],
      }),
      0,
    )
    const afterPin = (await loadAiPersonalization(owner)).memories
    assert.equal(afterPin[0]?.id, manualCreated.id, 'pinned memory sorts first')
    assert.equal(await clearAiMemories({ ...owner, scope: 'automatic' }), 1)
    assert.equal((await loadAiPersonalization(owner)).memories.length, 1, 'clearing automatic memories preserves manual ones')
    assert.equal(await clearAiMemories({ ...owner, scope: 'all' }), 1)
    assert.deepEqual((await loadAiPersonalization(owner)).memories, [])

    // Auto-sync v2: multi-slot add, update in place, pinned protection, auto-delete, and consolidation.
    const syncState = await saveAiPersonalization({ ...owner, instructions: '', memoryEnabled: true, autoMemoryEnabled: true })
    assert.deepEqual(await loadAiAutoMemoryOptIn(owner), { memoryEnabled: true, autoMemoryEnabled: true })
    const pinnedManual = await createAiMemory({ ...owner, text: '始终用简体中文交流。' })
    assert.ok(pinnedManual)
    await updateAiMemory({ ...owner, memoryId: pinnedManual.id, pinned: true })
    const rev1 = (await loadAiPersonalization(owner)).memoryRevision
    const synced1 = await applyAiAutoSyncAccountMemories({
      ...owner,
      memoryRevision: rev1,
      observedAt: new Date('2026-03-01T00:00:00Z'),
      ops: [
        { op: 'add', slot: 'profile', text: '用户是后端工程师。' },
        { op: 'add', slot: 'tech-stack', text: '主力技术栈是 Go 和 PostgreSQL。' },
        { op: 'update', targetId: pinnedManual.id, text: '尝试修改置顶记忆' },
      ],
    })
    assert.equal(synced1.length, 2, 'pinned memory is protected while new multi-slot facts are added')
    const afterSync1 = await loadAiPersonalization(owner)
    const techMem = afterSync1.memories.find((m) => m.text.includes('Go'))
    assert.ok(techMem?.id)
    assert.ok(techMem.automaticSlot?.startsWith('tech-stack:'))
    const synced2 = await applyAiAutoSyncAccountMemories({
      ...owner,
      memoryRevision: afterSync1.memoryRevision,
      observedAt: new Date('2026-03-02T00:00:00Z'),
      ops: [
        { op: 'update', targetId: techMem.id, text: '主力技术栈已升级为 Rust 和 PostgreSQL。' },
      ],
    })
    assert.equal(synced2[0]?.op, 'updated')
    const afterSync2 = await loadAiPersonalization(owner)
    assert.ok(afterSync2.memories.some((m) => m.text === '主力技术栈已升级为 Rust 和 PostgreSQL。'))
    const consolidated = await applyAiMemoryConsolidation({
      ...owner,
      memoryRevision: afterSync2.memoryRevision,
      ops: [{ op: 'delete', targetId: techMem.id }],
    })
    assert.equal(consolidated[0]?.op, 'deleted')
    await clearAiMemories({ ...owner, scope: 'all' })
    assert.equal(syncState.autoMemoryEnabled, true)

    // Persistent project saved memories: CRUD, auto-sync, pin ordering, duplicate refusal, and isolation.
    const {
      applyAiAutoSyncProjectMemories,
      createAiProjectSavedMemory,
      deleteAiProjectSavedMemory,
      listAiProjectSavedMemories,
      updateAiProjectSavedMemory,
    } = await import('../src/domain/ai-project-saved-memories.js')
    const pMem1 = await createAiProjectSavedMemory({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, userId: USER_ID, text: '后端统一使用 PostgreSQL 16。',
    })
    assert.equal(pMem1.outcome, 'saved')
    const dup = await createAiProjectSavedMemory({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, userId: USER_ID, text: '后端统一使用 PostgreSQL 16。',
    })
    assert.equal(dup.outcome, 'duplicate')
    const pMem2 = await createAiProjectSavedMemory({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, userId: USER_ID, text: '发布窗口固定在周四晚间。', pinned: true,
    })
    assert.equal(pMem2.outcome, 'saved')
    const projectList = await listAiProjectSavedMemories({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID })
    assert.equal(projectList.length, 2)
    assert.equal(projectList[0]?.pinned, true)
    assert.deepEqual(
      await listAiProjectSavedMemories({ workspaceId: WORKSPACE_ID, projectId: OTHER_PROJECT_ID }),
      [],
      'project memories stay isolated per project',
    )
    if (pMem1.outcome === 'saved') {
      const updatedProjectMem = await updateAiProjectSavedMemory({
        workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, memoryId: pMem1.memory.id, text: '后端统一使用 PostgreSQL 16 与 Fastify。',
      })
      assert.equal(updatedProjectMem?.text, '后端统一使用 PostgreSQL 16 与 Fastify。')
      assert.equal(
        await deleteAiProjectSavedMemory({ workspaceId: WORKSPACE_ID, projectId: OTHER_PROJECT_ID, memoryId: pMem1.memory.id }),
        false,
      )
      assert.equal(
        await deleteAiProjectSavedMemory({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, memoryId: pMem1.memory.id }),
        true,
      )
    }

    // Automatic project memory sync: adds source='automatic', updates unpinned, protects pinned & manual delete.
    const projectAuto1 = await applyAiAutoSyncProjectMemories({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      ops: [{ op: 'add', slot: 'architecture', text: '前端采用 React 18 + Vite 构建。' }],
    })
    assert.equal(projectAuto1.length, 1)
    assert.equal(projectAuto1[0]?.op, 'added')
    const projectAfterAuto = await listAiProjectSavedMemories({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID })
    const autoProjMem = projectAfterAuto.find((m) => m.source === 'automatic')
    assert.ok(autoProjMem?.id)
    const projectAuto2 = await applyAiAutoSyncProjectMemories({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      ops: [
        { op: 'update', targetId: autoProjMem.id, text: '前端采用 React 18 + Vite + TypeScript。' },
      ],
    })
    assert.equal(projectAuto2[0]?.op, 'updated')
    const projectAuto3 = await applyAiAutoSyncProjectMemories({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      ops: [{ op: 'delete', targetId: autoProjMem.id }],
    })
    assert.equal(projectAuto3[0]?.op, 'deleted')

    // Persistent L2 summary cache verifies evidence against current project candidates.
    const { loadLatestProjectMemorySummaryNotes } = await import('../src/domain/ai-project-memory-summary.js')
    await db.query(
      `INSERT INTO ai_project_memory_summaries(workspace_id, project_id, cache_key, notes, expires_at)
       VALUES ($1, $2, 'fixture-key', $3::jsonb, now() + interval '1 hour')`,
      [
        WORKSPACE_ID,
        timelineProject,
        JSON.stringify([
          { name: 'Old schedule', text: '交付日改到了周五。\n依据：The delivery day is now Friday.' },
          { name: 'Stale chat', text: '过期信息。\n依据：THIS_EVIDENCE_NO_LONGER_EXISTS' },
        ]),
      ],
    )
    const latestSummary = await loadLatestProjectMemorySummaryNotes(timeline)
    assert.ok(latestSummary)
    assert.equal(latestSummary.notes.length, 1, 'stale notes whose evidence disappeared are filtered out')
    assert.ok(latestSummary.notes[0]?.text.includes('The delivery day is now Friday.'))
  } finally {
    await pool?.end();
    await server?.stop();
    await db.close();
  }
});
