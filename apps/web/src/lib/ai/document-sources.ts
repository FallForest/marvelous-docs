import type { DocJson } from '../types'
import { hrefWithDocument } from '../url'
import type { AiDocumentSource } from './types'
import { normalizeSources, sourceHostname, type AiWebSource } from './citations'

/** Keep the deployment path and strip the chat's query parameters and fragment. */
export function documentSourceHref(documentId: string, appHref: string): string {
  const app = new URL(appHref)
  return new URL(hrefWithDocument(app.pathname, documentId), app.origin).href
}

/** Attach native links after Markdown conversion, outside any open code fence. */
export function appendDocumentSourceLinks(
  content: DocJson,
  sources: readonly AiDocumentSource[],
  appHref: string,
): DocJson {
  return appendSourceList(content, '参考文档', sources.map(source => ({
    title: source.title,
    href: documentSourceHref(source.documentId, appHref),
    detail: source.truncated ? '（部分正文）' : undefined,
  })))
}

/** Attach normalized web links from the reply to a figure saved on its own. */
export function appendWebSourceLinks(content: DocJson, sources: readonly AiWebSource[]): DocJson {
  const links = new Map<string, string>()
  for (const source of normalizeSources(sources)) {
    if (!links.has(source.url)) links.set(source.url, source.title || sourceHostname(source.url))
  }
  return appendSourceList(content, '网页引用', [...links].map(([href, title]) => ({ href, title })))
}

function appendSourceList(
  content: DocJson,
  heading: string,
  sources: readonly { title: string; href: string; detail?: string }[],
): DocJson {
  const blocks = content.doc.content
  if (!Array.isArray(blocks) || !blocks.length || !sources.length) return content

  const items = sources.map(source => ({
    type: 'listItem',
    content: [{
      type: 'paragraph',
      content: [{
        type: 'text',
        text: source.title,
        marks: [{ type: 'link', attrs: {
          href: source.href,
          target: '_blank',
          rel: 'noopener noreferrer',
        } }],
      }, ...(source.detail ? [{ type: 'text', text: source.detail }] : [])],
    }],
  }))

  return {
    ...content,
    doc: {
      ...content.doc,
      content: [
        ...blocks,
        { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: heading }] },
        { type: 'bulletList', content: items },
      ],
    },
  }
}
