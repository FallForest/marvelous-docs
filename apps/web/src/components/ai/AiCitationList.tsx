import { useMemo } from 'react'
import type { AiWebSource } from '../../lib/ai/citations'
import { normalizeSources, sourceHostname } from '../../lib/ai/citations'
import { documentSourceHref, type AiDocumentSource } from '../../lib/ai'

export type AiCitationListProps = {
  sources?: readonly AiWebSource[]
  documents?: readonly AiDocumentSource[]
}

function CitationLink({ href, title, detail }: { href: string; title: string; detail?: string }) {
  return <a
    className="ai-citation-link"
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    referrerPolicy="no-referrer"
  >
    <span className="ai-citation-title" dir="auto">{title}</span>
    {detail && <span className="ai-citation-host" dir="auto">{detail}</span>}
    <span className="visually-hidden">（在新标签页打开）</span>
  </a>
}

/**
 * The source footer for an assistant answer.
 *
 * This list is a supplement, not a citation pass: the caller keeps the inline
 * `[n](url)` labels produced by `appendInlineCitations`. Nothing here performs
 * a lookup or rewrites the answer.
 */
export default function AiCitationList({ sources, documents }: AiCitationListProps) {
  const normalized = useMemo(() => normalizeSources(sources ?? []), [sources])
  const count = normalized.length + (documents?.length ?? 0)
  if (!count) return null

  return <details className="ai-citations" open={normalized.length > 0}>
    <summary className="ai-citations-summary">
      <span>{normalized.length ? '来源' : '参考文档'}</span>
      <small className="ai-citations-count">{count} 条</small>
    </summary>
    {normalized.length > 0 && <ol className="ai-citation-list" aria-label="网页来源">
      {normalized.map((source, index) => {
        const host = sourceHostname(source.url) || source.url
        const title = source.title || host
        return <li key={source.url + ':' + index} className="ai-citation-item">
          <span className="ai-citation-index" aria-hidden="true">[{index + 1}]</span>
          <CitationLink href={source.url} title={title} detail={title !== host ? host : undefined} />
        </li>
      })}
    </ol>}
    {Boolean(documents?.length) && <ul className="ai-citation-list ai-citation-list--documents" aria-label="参考文档">
      {documents?.map((document, index) => <li key={document.documentId} className="ai-citation-item">
        {document.citationOffsets?.length ? <span className="ai-citation-index" aria-hidden="true">文档 {index + 1}</span> : null}
        <CitationLink
          href={documentSourceHref(document.documentId, window.location.href)}
          title={document.title}
          detail={document.truncated ? '部分正文' : undefined}
        />
      </li>)}
    </ul>}
  </details>
}
