/**
 * The document address.
 *
 * A document used to have no address at all: a reload reopened whatever the
 * bootstrap picked first, the back button did nothing, and a reader could not
 * send a link to a colleague. The id lives in `?doc=` rather than a path
 * segment because the server already answers every path with `index.html`
 * (nginx `try_files`), so a path segment buys nothing and would need a router.
 *
 * Everything here is pure string handling except `syncDocumentUrl`, so the
 * parsing rules are unit-tested without a DOM.
 */

export const DOC_PARAM = 'doc'

/** The document id named by a `location.search`, or null. */
export function readDocumentId(search: string): string | null {
  const id = new URLSearchParams(search).get(DOC_PARAM)
  return id && id.trim() ? id : null
}

/** The same href with `doc` set (or removed when null); other params survive. */
export function hrefWithDocument(href: string, docId: string | null): string {
  // A base is required to parse a relative href; the origin is never emitted
  // because only path, query and hash are rebuilt below.
  const url = new URL(href, 'http://address.invalid')
  if (docId) url.searchParams.set(DOC_PARAM, docId)
  else url.searchParams.delete(DOC_PARAM)
  return url.pathname + url.search + url.hash
}

/**
 * Raster image types a document image may carry inline.
 *
 * SVG is deliberately absent: it is not a raster image and is the one image
 * format that can carry script. The editor still allows SVG in the body as an
 * ordinary image, but the preview viewer and the public renderer use this
 * validator and must not become a second, less careful renderer.
 */
const RASTER_DATA_IMAGE_TYPES = new Set([
  'png', 'apng', 'jpeg', 'jpg', 'gif', 'webp', 'avif', 'bmp', 'x-icon', 'vnd.microsoft.icon', 'tiff',
])

/**
 * The data URL header this validator accepts, matched against a bounded prefix.
 *
 * `base64` is required: a plain data payload can be markup, and the marker is
 * what distinguishes the encoded raster the editor writes. Only the prefix is
 * inspected, so a multi-megabyte image body is never scanned by this test.
 */
const DATA_IMAGE_HEADER = /^data:image\/([a-z0-9.+-]+)(?:;[^,;]+)*;base64,/i
const DATA_IMAGE_HEADER_LIMIT = 256

/**
 * The only document image source that may be displayed or previewed.
 *
 * A document image may be a raster data URL (images inserted before uploads
 * existed), a relative upload location, or an http(s) address. Anything else -
 * `javascript:`, `file:`, `blob:`, an SVG data URL, an address carrying
 * credentials - is rejected before it becomes a request.
 *
 * Parsing against a fixed base makes this pure string handling: the public
 * static renderer validates a relative source without a browser DOM. The
 * original address is returned rather than `url.href`, so a document link is
 * never rewritten; each caller escapes it for its own output.
 */
export function safeDocumentImageSource(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const src = value.trim()
  // Control characters can hide a scheme from a naive check and are never part
  // of an editor-produced image address.
  if (!src || /[\u0000-\u001f\u007f]/.test(src)) return null
  if (/^data:/i.test(src)) {
    const match = DATA_IMAGE_HEADER.exec(src.slice(0, DATA_IMAGE_HEADER_LIMIT))
    return match && RASTER_DATA_IMAGE_TYPES.has(match[1].toLowerCase()) ? src : null
  }
  try {
    const url = new URL(src, 'https://address.invalid/')
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    return src
  } catch {
    return null
  }
}

/**
 * Points the address bar at the open document without adding a history entry.
 *
 * pushState would turn every document switch into a navigation, so "back" would
 * walk a trail of documents the reader has already left. replaceState keeps the
 * address honest and leaves "back" meaning what it meant before documents had
 * URLs. The existing history state is preserved: the shell is not the only
 * writer of `history.state`.
 */
export function syncDocumentUrl(docId: string | null): void {
  if (typeof window === 'undefined') return
  const next = hrefWithDocument(window.location.href, docId)
  const current = window.location.pathname + window.location.search + window.location.hash
  if (next === current) return
  try {
    window.history.replaceState(window.history.state, '', next)
  } catch {
    // A frame that refuses the rewrite must not take the document switch down
    // with it; the address bar is the only thing lost.
  }
}
