import test from 'node:test'
import assert from 'node:assert/strict'
import { AiVoiceSession } from '../src/lib/ai/voice.ts'
import type {
  AiVoiceCaption,
  AiVoiceConnectionState,
  AiVoiceTranscriptEntry,
} from '../src/lib/ai/voice.ts'

/**
 * The WebRTC voice call, driven through fakes.
 *
 * The regressions worth pinning live in event ordering, not in the happy path:
 * a data channel that opens before the peer reports `connected`, a transcript
 * that arrives for a response which is then cancelled, and a delayed user
 * transcription that lands after the assistant reply. None of those throw, so
 * each is asserted through the transcript a caller would actually get.
 */

const SDP = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'a=setup:actpass',
].join('\r\n') + '\r\n'

type Payload = Record<string, any>

class FakeTrack {
  readonly kind = 'audio'
  enabled = false
  readyState = 'live'
  stopped = false

  stop(): void {
    this.stopped = true
    this.readyState = 'ended'
  }
}

class FakeStream {
  constructor(readonly tracks: FakeTrack[]) {}

  getTracks(): FakeTrack[] { return this.tracks }
  getAudioTracks(): FakeTrack[] { return this.tracks }
}

class FakeChannel {
  readyState = 'connecting'
  closed = false
  readonly sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(readonly label: string) {}

  send(raw: string): void {
    if (this.readyState !== 'open') throw new Error('data channel is not open')
    this.sent.push(raw)
  }

  close(): void {
    this.closed = true
    this.readyState = 'closed'
  }

  payloads(): Payload[] {
    return this.sent.map((raw) => JSON.parse(raw) as Payload)
  }

  /** The open event is delivered manually; no real peer exists here. */
  open(): void {
    this.readyState = 'open'
    this.onopen?.()
  }

  receive(payload: Payload): void {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }
}

class FakePeer {
  connectionState = 'new'
  iceConnectionState = 'new'
  /** Complete up front so the ICE wait resolves without a mocked timeout. */
  iceGatheringState = 'complete'
  localDescription: { type: string; sdp: string } | null = null
  remoteDescription: { type: string; sdp: string } | null = null
  ontrack: ((event: unknown) => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  closeCalled = false
  readonly channels: FakeChannel[] = []

  constructor(
    private readonly peers: FakePeer[],
    private readonly autoConnect: boolean,
  ) {
    peers.push(this)
  }

  createDataChannel(label: string): FakeChannel {
    const channel = new FakeChannel(label)
    this.channels.push(channel)
    return channel
  }

  /** Accepting the answer is the only thing that connects this fake. */
  connect(): void {
    this.connectionState = 'connected'
    this.onconnectionstatechange?.()
  }

  async setRemoteDescription(description: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = description
    if (this.autoConnect) this.connect()
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: 'offer', sdp: SDP }
  }

  async setLocalDescription(description: { type: string; sdp: string }): Promise<void> {
    this.localDescription = description
  }

  addTrack(): void {}

  addEventListener(): void {}
  removeEventListener(): void {}

  close(): void {
    this.closeCalled = true
    this.connectionState = 'closed'
  }
}

/**
 * One self-contained browser fixture: window/navigator/document/peer/fetch are
 * installed with Object.defineProperties and restored by the caller's finally.
 */
function createVoiceFixture(options: {
  autoConnect?: boolean
  history?: readonly AiVoiceTranscriptEntry[]
} = {}) {
  const autoConnect = options.autoConnect ?? true
  const tracks = [new FakeTrack()]
  const stream = new FakeStream(tracks)
  const peers: FakePeer[] = []
  const created: string[] = []
  const timers = new Map<number, () => void>()
  let timerSeq = 0

  class TestPeer extends FakePeer {
    constructor() { super(peers, autoConnect) }
  }

  const audio = {
    autoplay: false,
    srcObject: null as unknown,
    muted: false,
    paused: false,
    play: async () => undefined,
    pause() { this.paused = true },
    removeAttribute() {},
  }

  const fetchCalls: { url: string; init: Payload }[] = []
  const windowFake = {
    isSecureContext: true,
    RTCPeerConnection: TestPeer,
    // Pending-response guards are stored, never fired: the tests drive events.
    setTimeout: (callback: () => void) => { timerSeq += 1; timers.set(timerSeq, callback); return timerSeq },
    clearTimeout: (id: number) => { timers.delete(id) },
  }
  const navigatorFake = { mediaDevices: { getUserMedia: async () => stream } }
  const documentFake = { createElement: (tag: string) => { created.push(tag); return audio } }
  const fetchFake = async (input: string, init: Payload) => {
    fetchCalls.push({ url: input, init })
    return new Response(JSON.stringify({ sdp: SDP }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const overrides: Record<string, unknown> = {
    window: windowFake,
    navigator: navigatorFake,
    document: documentFake,
    fetch: fetchFake,
    RTCPeerConnection: TestPeer,
    MediaStream: FakeStream,
  }
  const previous = new Map<string, PropertyDescriptor | undefined>()
  const descriptors: Record<string, PropertyDescriptor> = {}
  for (const [key, value] of Object.entries(overrides)) {
    const current = Object.getOwnPropertyDescriptor(globalThis, key)
    assert.ok(!current || current.configurable, 'cannot stub non-configurable global ' + key)
    previous.set(key, current)
    descriptors[key] = { configurable: true, writable: true, value }
  }
  Object.defineProperties(globalThis, descriptors)

  const restore = () => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }

  const captions: AiVoiceCaption[] = []
  const states: AiVoiceConnectionState[] = []
  const errors: string[] = []
  const readyLog: boolean[] = []
  const pendingLog: boolean[] = []
  const session = new AiVoiceSession({
    token: 'test-token',
    history: options.history ?? [],
    onCaption: (caption) => captions.push(caption),
    onStateChange: (state) => states.push(state),
    onError: (message) => errors.push(message),
    onReadyChange: (ready) => readyLog.push(ready),
    onResponsePendingChange: (pending) => pendingLog.push(pending),
  })

  const peer = (): FakePeer => {
    assert.equal(peers.length, 1, 'start() must open exactly one peer connection')
    return peers[0]!
  }
  const channel = (): FakeChannel => {
    const dataChannel = peer().channels[0]
    assert.ok(dataChannel, 'the events channel must be created before the offer')
    return dataChannel
  }
  const startSession = async (openChannel = true): Promise<FakeChannel> => {
    assert.equal(await session.start(), true)
    if (openChannel) channel().open()
    return channel()
  }

  return {
    session, peer, channel, startSession, restore,
    tracks, audio, created, captions, states, errors, readyLog, pendingLog, fetchCalls,
  }
}

test('seeding sends context only, gates the microphone until open and leaves the transcript empty', async () => {
  const voice = createVoiceFixture({ history: [{ role: 'user', text: '早' }, { role: 'assistant', text: '你好' }] })
  try {
    assert.equal(await voice.session.start(), true)
    const channel = voice.channel()
    assert.equal(channel.label, 'oai-events')
    assert.ok(voice.created.includes('audio'), 'remote audio must be created through document')
    assert.ok(voice.peer().localDescription!.sdp.startsWith('v=0'))
    assert.equal(voice.fetchCalls.length, 1)
    assert.ok(voice.fetchCalls[0]!.url.endsWith('/api/v1/ai/voice/connect'))
    assert.equal(voice.fetchCalls[0]!.init.headers.Authorization, 'Bearer test-token')
    assert.ok(JSON.parse(voice.fetchCalls[0]!.init.body).sdp.startsWith('v=0'))

    // The microphone stays closed until both the transport and the seed history are ready.
    assert.deepEqual(voice.tracks.map((track) => track.enabled), [false])
    channel.open()
    assert.deepEqual(voice.tracks.map((track) => track.enabled), [true])
    assert.deepEqual(voice.readyLog, [true])
    assert.equal(voice.session.connectionState, 'connected')
    assert.deepEqual(voice.states, ['requesting-microphone', 'connecting', 'connected'])

    const sent = channel.payloads()
    assert.deepEqual(sent.map((payload) => payload.type), ['conversation.item.create', 'conversation.item.create'])
    assert.equal(sent[0]!.item.role, 'user')
    assert.equal(sent[0]!.item.content[0].type, 'input_text')
    assert.equal(sent[0]!.item.content[0].text, '早')
    assert.equal(sent[1]!.item.role, 'assistant')
    assert.equal(sent[1]!.item.content[0].type, 'output_text')
    assert.equal(sent[1]!.item.content[0].text, '你好')
    assert.match(sent[0]!.item.id, /^hist_/)
    // Seeded turns are context, so they ask for no reply and become no caption.
    assert.equal(sent.some((payload) => payload.type === 'response.create'), false)
    assert.deepEqual(voice.captions, [])
    assert.deepEqual(voice.session.getTranscript(), [])
  } finally {
    voice.restore()
  }
})

test('typed text sends input_text plus a default response.create and echoes exactly once', async () => {
  const voice = createVoiceFixture()
  try {
    const channel = await voice.startSession()
    assert.equal(voice.session.sendText('  你好世界  '), true)

    const typed = channel.payloads()
    assert.deepEqual(typed.map((payload) => payload.type), ['conversation.item.create', 'response.create'])
    const item = typed[0]!.item
    assert.equal(item.id, typed[0]!.event_id)
    assert.equal(item.role, 'user')
    assert.equal(item.content[0].type, 'input_text')
    assert.equal(item.content[0].text, '你好世界')
    // The server owns the modalities; narrowing this to text would silence audio.
    assert.deepEqual(typed[1], { type: 'response.create' })

    assert.deepEqual(
      voice.captions.map((caption) => [caption.role, caption.final, caption.text]),
      [['user', true, '你好世界']],
    )
    // A provider echo for the same client item id must not duplicate the turn.
    channel.receive({ type: 'conversation.item.added', item: { id: item.id, role: 'user' } })
    channel.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: item.id, transcript: '你好世界' })
    assert.equal(voice.captions.filter((caption) => caption.final).length, 1)
    assert.deepEqual(voice.session.getTranscript(), [{ role: 'user', text: '你好世界' }])

    // Text input waits for the in-flight response, then unlocks on response.done.
    assert.deepEqual(voice.pendingLog, [true])
    assert.equal(voice.session.sendText('第二句'), false)
    channel.receive({ type: 'response.created', response: { id: 'resp_t' } })
    channel.receive({ type: 'response.done', response: { id: 'resp_t', status: 'completed' } })
    assert.deepEqual(voice.pendingLog, [true, false])
    assert.equal(voice.session.sendText('第二句'), true)
  } finally {
    voice.restore()
  }
})

test('a delayed user transcript keeps its place ahead of an already settled assistant reply', async () => {
  const voice = createVoiceFixture()
  try {
    const channel = await voice.startSession()
    channel.receive({ type: 'input_audio_buffer.committed', item_id: 'item_user_1' })
    channel.receive({ type: 'response.output_item.added', item: { id: 'item_asst_1', role: 'assistant' }, response_id: 'resp_1' })
    channel.receive({ type: 'response.output_audio_transcript.done', item_id: 'item_asst_1', response_id: 'resp_1', transcript: '回答' })

    // An assistant final is held until its response reports completed.
    assert.deepEqual(voice.session.getTranscript(), [])
    channel.receive({ type: 'response.done', response: { id: 'resp_1', status: 'completed' } })
    assert.deepEqual(voice.captions.map((caption) => caption.text), ['回答'])

    channel.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_user_1', transcript: '问题' })
    assert.deepEqual(voice.session.getTranscript(), [
      { role: 'user', text: '问题' },
      { role: 'assistant', text: '回答' },
    ])
  } finally {
    voice.restore()
  }
})

test('a transcript for a cancelled response never surfaces, and disconnect stops the microphone', async () => {
  const voice = createVoiceFixture()
  try {
    const channel = await voice.startSession()
    channel.receive({ type: 'response.output_item.added', item: { id: 'item_cancel_1', role: 'assistant' }, response_id: 'resp_cancel_1' })
    channel.receive({ type: 'response.output_audio_transcript.done', item_id: 'item_cancel_1', response_id: 'resp_cancel_1', transcript: '被取消的半句' })
    channel.receive({ type: 'response.done', response: { id: 'resp_cancel_1', status: 'cancelled' } })

    assert.deepEqual(voice.captions, [])
    assert.deepEqual(voice.session.getTranscript(), [])

    // Handlers are detached on our own teardown, so a late close is not a failure.
    const lateClose = channel.onclose
    voice.session.disconnect()
    assert.equal(voice.session.connectionState, 'disconnected')
    assert.equal(voice.tracks[0]!.stopped, true)
    assert.equal(voice.tracks[0]!.enabled, false)
    assert.equal(channel.closed, true)
    assert.equal(voice.peer().closeCalled, true)
    assert.equal(voice.audio.srcObject, null)
    lateClose?.()
    assert.deepEqual(voice.errors, [])
  } finally {
    voice.restore()
  }
})

test('a channel that opens before the peer connects waits for both before unblocking input', async () => {
  const voice = createVoiceFixture({ autoConnect: false, history: [{ role: 'user', text: '早' }] })
  try {
    assert.equal(await voice.session.start(), true)
    const channel = voice.channel()
    assert.equal(voice.session.connectionState, 'connecting')

    channel.open()
    assert.deepEqual(voice.readyLog, [])
    assert.deepEqual(voice.tracks.map((track) => track.enabled), [false])
    assert.equal(voice.session.sendText('太早'), false)

    voice.peer().connect()
    assert.deepEqual(voice.readyLog, [true])
    assert.deepEqual(voice.tracks.map((track) => track.enabled), [true])
    assert.equal(voice.session.sendText('可以了'), true)
  } finally {
    voice.restore()
  }
})
