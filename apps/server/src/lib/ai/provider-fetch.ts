import { Buffer } from 'node:buffer'
import { lookup as dnsLookup } from 'node:dns'
import type { LookupAddress, LookupOptions } from 'node:dns'
import { request as httpsRequest } from 'node:https'
import type { RequestOptions as HttpsRequestOptions } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { BlockList, isIP } from 'node:net'
import { Readable } from 'node:stream'
import { checkServerIdentity } from 'node:tls'
import { aiFailure, isAbortError } from './errors.js'
import { endpointFor, usableBaseUrl } from './settings.js'
import type { AiUpstream } from './types.js'

/**
 * The one transport that decides how an AI upstream is reached.
 *
 * Two kinds of upstream exist. An operator-configured environment URL (the
 * default) keeps using the global `fetch`, so a private or self-hosted provider
 * — and every test double that replaces `fetch` — behaves exactly as before.
 * A workspace-managed upstream is different: its base URL is chosen by a
 * workspace administrator rather than by the deployment operator, so it must be
 * a public internet host and the request must never be able to reach cloud
 * metadata, a cluster service, or a loopback port. That path therefore uses
 * `node:https` directly and pins the connection to an address it classified as
 * public at connect time.
 *
 * Everything unsafe about the managed path lives in this module: the base URL
 * shape, address classification, the socket itself, redirect refusal, and the
 * Response wrapper. Call sites only pass a path and an init.
 */

/** How many characters a managed base URL may have. */
const MAX_BASE_URL_CHARS = 2_000

/** RFC 1123 label: 1-63 characters, no leading or trailing hyphen. */
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

/** Reserved, private, link-local, documentation, multicast and "this network". */
const RESERVED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]

/**
 * IPv6 is accepted only from the global-unicast range `2000::/3`. Within that
 * range these subnets are still refused: the IETF protocol-assignment block
 * (Teredo, benchmarking, ORCHID, ...), documentation, the deprecated 6bone, and
 * 6to4 — 6to4 and Teredo can encapsulate an arbitrary IPv4 destination, which
 * would turn an address check into a bypass.
 */
const RESERVED_IPV6: ReadonlyArray<readonly [string, number]> = [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3ffe::', 16],
  ['3fff::', 20],
]

function buildBlockList(subnets: ReadonlyArray<readonly [string, number]>, type: 'ipv4' | 'ipv6'): BlockList {
  const list = new BlockList()
  for (const [address, prefix] of subnets) list.addSubnet(address, prefix, type)
  return list
}

const RESERVED_V4 = buildBlockList(RESERVED_IPV4, 'ipv4')
const GLOBAL_V6 = buildBlockList([['2000::', 3] as const], 'ipv6')
const RESERVED_V6 = buildBlockList(RESERVED_IPV6, 'ipv6')

/**
 * True when `address` is a globally routable unicast address.
 *
 * IPv4 is accepted unless it belongs to a reserved or private network. IPv6 is
 * accepted only from `2000::/3` minus the special subnets above; that also
 * rejects IPv4-mapped (`::ffff:…`), NAT64, Teredo and 6to4 forms, which are the
 * documented ways to smuggle a private IPv4 destination past a naive check.
 * Exported so the classifier can be unit-tested without opening a socket.
 */
export function isPublicProviderAddress(address: string): boolean {
  const text = typeof address === 'string' ? address.trim() : ''
  if (!text || text.includes('%')) return false
  const version = isIP(text)
  try {
    if (version === 4) return !RESERVED_V4.check(text, 'ipv4')
    if (version === 6) return GLOBAL_V6.check(text, 'ipv6') && !RESERVED_V6.check(text, 'ipv6')
  } catch {
    // A shape BlockList cannot parse is never a public address.
    return false
  }
  return false
}

type ManagedBase = {
  hostname: string
  port: number
  /** Canonical path with every trailing slash removed ('' for the root). */
  path: string
}

/**
 * Validate the managed hostname: a DNS name, never an IP literal (including a
 * bracketed IPv6 literal), never single-label, and never a name that resolves
 * only inside a machine or a local network by convention.
 */
function managedHostname(value: string): string | null {
  const raw = value.trim()
  if (!raw || raw.startsWith('[') || raw.includes(']') || raw.includes('%')) return null
  // A trailing dot is the same absolute name; drop it so the canonical form and
  // the TLS server name do not disagree.
  const name = raw.endsWith('.') ? raw.slice(0, -1) : raw
  if (!name || isIP(name) !== 0) return null
  if (name.length > 253) return null
  const labels = name.split('.')
  // A single label (including `localhost`) can only be resolved by local search
  // domains, so it can never be a public provider.
  if (labels.length < 2) return null
  if (!labels.every((label) => HOSTNAME_LABEL.test(label))) return null
  const lower = name.toLowerCase()
  if (lower.endsWith('.localhost') || lower.endsWith('.local')) return null
  return name
}

function parseManagedBase(value: string): ManagedBase | null {
  if (typeof value !== 'string' || value.length > MAX_BASE_URL_CHARS) return null
  // The shared environment check already rejects non-HTTP(S), credentials,
  // queries and fragments. Keeping it first means the two paths cannot drift.
  if (!usableBaseUrl(value)) return null
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password || url.search || url.hash) return null
  const hostname = managedHostname(url.hostname)
  if (!hostname) return null
  return {
    hostname,
    port: url.port ? Number(url.port) : 443,
    path: url.pathname.replace(/\/+$/, ''),
  }
}

/**
 * Canonical managed base URL, or null when the value may not be used.
 *
 * The result is `https://host[:port][/path]` with the trailing path slash
 * removed, so it can be compared and stored without a second normalisation step.
 */
export function normalizeManagedAiBaseUrl(value: string): string | null {
  const base = parseManagedBase(value)
  if (!base) return null
  const port = base.port === 443 ? '' : ':' + String(base.port)
  return 'https://' + base.hostname + port + base.path
}

/**
 * Resolve an endpoint path against the base, refusing anything that could
 * escape the base path or smuggle a fragment/authority into the request line.
 */
function requestPathFor(base: ManagedBase, path: string): string | null {
  if (typeof path !== 'string') return null
  const suffix = path.trim().replace(/^\/+/, '')
  if (!suffix) return null
  if (/[\u0000-\u001f\u007f#\\]/.test(suffix)) return null
  if (suffix.includes('://')) return null
  const [pathOnly = ''] = suffix.split('?')
  for (const segment of pathOnly.split('/')) {
    if (segment === '.' || segment === '..') return null
  }
  return base.path + '/' + suffix
}

/**
 * Resolve every address for the provider and hand the socket only classified
 * public ones.
 *
 * This function is installed as the `lookup` option of the TLS socket, so it
 * runs at connect time against the same DNS answer the connection will use: the
 * check is bound to the connection instead of racing a later resolution. All
 * addresses are requested (`all: true`) and filtered; an answer with no usable
 * address fails the connection rather than falling back to an unvalidated one.
 * `autoSelectFamily` is disabled at the request, so the single address returned
 * here is the only one the socket may try.
 */
function noPublicAddressError(): NodeJS.ErrnoException {
  // The message is internal only: the request error handler replaces it with
  // the shared failure code before anything reaches a caller.
  const failure = new Error('No public address for the managed AI upstream') as NodeJS.ErrnoException
  failure.code = 'ENOTFOUND'
  return failure
}

function guardedLookup(
  hostname: string,
  options: LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
): void {
  const family = options.family === 4 || options.family === 6 ? options.family : 0
  dnsLookup(hostname, { all: true, family, verbatim: true }, (error, addresses: LookupAddress[]) => {
    if (error) {
      callback(error, [])
      return
    }
    const usable = addresses.filter((entry) => isPublicProviderAddress(entry.address))
    if (!usable.length) {
      callback(noPublicAddressError(), [])
      return
    }
    // Prefer IPv4 when both families are available: a v4-only container network
    // cannot reach an IPv6 answer, and `autoSelectFamily` is deliberately off.
    const ordered = [...usable].sort((left, right) => (left.family === 4 ? 0 : 1) - (right.family === 4 ? 0 : 1))
    if (options.all) {
      callback(null, ordered)
      return
    }
    // Callback shape the socket asked for: one address plus its family.
    const [first] = ordered
    if (!first) {
      callback(noPublicAddressError(), [])
      return
    }
    callback(null, first.address, first.family)
  })
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('The operation was aborted.', 'AbortError')
}

function headerRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {}
  headers.forEach((value, name) => {
    record[name] = value
  })
  return record
}

/**
 * Wrap the Node response without ever buffering it.
 *
 * Only `content-type` is copied: it is the single header the consumers need
 * (`isJsonResponse`), and a whitelist means an upstream cannot inject a header
 * the rest of the process might trust. Redirects are refused instead of being
 * followed. `null` is used for statuses that must not carry a body.
 */
function responseFor(incoming: IncomingMessage): Response {
  const status = incoming.statusCode ?? 0
  // 1xx never reaches this callback; 3xx would have to be followed, which this
  // transport refuses; anything outside the HTTP range is a protocol failure.
  if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
    incoming.destroy()
    throw aiFailure('AI_UPSTREAM_ERROR')
  }

  const headers = new Headers()
  const contentType = incoming.headers['content-type']
  const type = Array.isArray(contentType) ? contentType[0] : contentType
  if (typeof type === 'string' && type.trim()) headers.set('content-type', type)

  if (status === 204 || status === 205 || status === 304) {
    // Drain whatever a broken provider sent anyway; a Response body is invalid
    // for these statuses.
    incoming.resume()
    return new Response(null, { status, headers })
  }

  const body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>
  return new Response(body, { status, headers })
}

type ManagedRequestOptions = HttpsRequestOptions & { autoSelectFamily?: boolean }

/**
 * Perform one managed HTTPS request.
 *
 * TLS validation is explicit (`rejectUnauthorized`, `checkServerIdentity`,
 * `servername`, minimum version), no agent is reused (`agent: false`), and the
 * abort signal tears down both the request and the streaming response, so a
 * cancelled turn cannot leave a provider socket running in the background.
 */
function requestManaged(
  options: ManagedRequestOptions,
  payload: Buffer | null,
  signal: AbortSignal | null,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let incoming: IncomingMessage | null = null
    let request: ReturnType<typeof httpsRequest> | null = null

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      // Abort errors are re-thrown unchanged so callers can classify them;
      // everything else becomes the shared, message-free failure code.
      reject(isAbortError(error) ? error : aiFailure('AI_UPSTREAM_ERROR'))
    }

    const onAbort = () => {
      const reason = abortReason(signal as AbortSignal)
      // Destroying an already handed-off response is how a mid-stream abort
      // reaches the reader; the adapter turns it into a stream error.
      incoming?.destroy(reason)
      request?.destroy(reason)
      if (!settled) {
        settled = true
        cleanup()
        reject(reason)
      }
    }

    const onResponse = (response: IncomingMessage) => {
      incoming = response
      if (settled) {
        response.destroy()
        return
      }
      let built: Response
      try {
        built = responseFor(response)
      } catch (error) {
        settled = true
        cleanup()
        reject(error)
        return
      }
      settled = true
      // The abort listener stays installed until the body is closed: an abort
      // after the headers arrives still has to stop the stream.
      response.once('close', cleanup)
      resolve(built)
    }

    try {
      request = httpsRequest(options, onResponse)
    } catch {
      cleanup()
      reject(aiFailure('AI_UPSTREAM_ERROR'))
      return
    }

    request.on('error', (error) => {
      // After the Response is handed to the caller, stream/transport errors are
      // reported through the body by the stream adapter.
      if (settled) return
      fail(error)
    })
    request.once('close', () => {
      // No response ever arrived (DNS, TCP or TLS failure): drop the listener.
      if (!incoming) cleanup()
    })

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        onAbort()
        return
      }
    }

    request.end(payload ?? undefined)
  })
}

/**
 * Managed transport: validate the base on every call, then issue a single
 * non-redirecting HTTPS request whose connection is pinned to a public address.
 */
async function managedFetch(upstream: AiUpstream, path: string, init: RequestInit): Promise<Response> {
  // Re-validated per request rather than once at configuration time: a stored
  // value can be edited, and the shape check is cheap.
  const base = parseManagedBase(upstream.baseUrl)
  if (!base) throw aiFailure('AI_UPSTREAM_ERROR')
  const requestPath = requestPathFor(base, path)
  if (!requestPath) throw aiFailure('AI_UPSTREAM_ERROR')

  // Every existing call site is one of these two shapes: a JSON POST with a
  // string body, or a GET with no body. Anything else is refused instead of
  // being coerced, so a future caller cannot silently lose a streamed upload.
  const method = (init.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'POST') throw aiFailure('AI_UPSTREAM_ERROR')
  const textBody = init.body ?? null
  if (textBody !== null && typeof textBody !== 'string') throw aiFailure('AI_UPSTREAM_ERROR')
  if (method === 'GET' && textBody !== null) throw aiFailure('AI_UPSTREAM_ERROR')

  const signal = init.signal ?? null
  if (signal?.aborted) throw abortReason(signal)

  const headers = new Headers(init.headers)
  // The socket, not the caller, owns connection-level headers.
  headers.delete('host')
  headers.set('accept-encoding', 'identity')
  const payload = textBody === null ? null : Buffer.from(textBody, 'utf8')
  if (payload) headers.set('content-length', String(payload.byteLength))

  const options: ManagedRequestOptions = {
    protocol: 'https:',
    hostname: base.hostname,
    port: base.port,
    path: requestPath,
    method,
    headers: headerRecord(headers),
    // Never reuse or pool a connection: one request, one freshly validated
    // route to the provider.
    agent: false,
    // Explicit TLS validation. `servername` drives SNI and certificate matching
    // against the configured hostname, not the resolved IP address.
    servername: base.hostname,
    rejectUnauthorized: true,
    checkServerIdentity,
    minVersion: 'TLSv1.2',
    // The classifier is the socket's resolver: the checked address is the
    // address connected to, with no second lookup in between.
    lookup: guardedLookup,
    autoSelectFamily: false,
  }

  return requestManaged(options, payload, signal)
}

/**
 * One transport for every AI upstream request.
 *
 * Environment-configured providers keep the pooled, userland `fetch` behaviour
 * (and its test doubles). A workspace-managed upstream goes through the pinned
 * HTTPS path above.
 */
export async function fetchAiUpstream(upstream: AiUpstream, path: string, init: RequestInit): Promise<Response> {
  if (!isWorkspaceManaged(upstream)) return fetch(endpointFor(upstream.baseUrl, path), init)
  return managedFetch(upstream, path, init)
}

/**
 * `workspaceManaged` is declared on `AiUpstream` in `types.ts`; that field is
 * added separately. It is read structurally so this module keeps compiling in
 * both worlds, and an upstream object without the flag keeps the environment
 * behaviour it had before the field existed.
 */
function isWorkspaceManaged(upstream: AiUpstream): boolean {
  return (upstream as AiUpstream & { workspaceManaged?: boolean }).workspaceManaged === true
}