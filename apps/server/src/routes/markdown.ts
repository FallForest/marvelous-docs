import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { fail, parse } from '../core/http.js'
import { markdownToTiptap, tiptapToHtml } from '../lib/markdown/index.js'
import { parseNativeEditorDocument } from '../lib/schema.js'
import { contentSchema } from './schemas.js'
import type { RouteDeps } from './deps.js'

const MAX_RENDER_CHARS = 500000

/**
 * Markdown → Tiptap JSON for the CLI, plus an HTML render of an unsaved editor
 * snapshot. Both require authentication because they spend CPU on caller-supplied bodies.
 */
export function registerMarkdownRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/api/v1/markdown/convert', { preHandler: [deps.authenticate.preHandler, deps.rateLimit(60, 5 * 60 * 1000)] }, async (request, reply) => {
    const input = parse(z.object({ markdown: z.string().min(1).max(500000) }), request.body)
    if (!input) return fail(reply, 400, 'INVALID_INPUT', 'Provide markdown text.')
    const doc = markdownToTiptap(input.markdown)
    return { content: { schemaVersion: 1, doc } }
  })

  app.post('/api/v1/markdown/render-html', { preHandler: [deps.authenticate.preHandler, deps.rateLimit(60, 5 * 60 * 1000)] }, async (request, reply) => {
    const input = parse(z.object({
      title: z.string().max(500),
      content: contentSchema,
    }).strict(), request.body)
    if (!input) return fail(reply, 400, 'INVALID_INPUT', 'Provide a title and schemaVersion 1 content.')

    if (JSON.stringify(input.content).length > MAX_RENDER_CHARS) {
      return fail(reply, 400, 'INVALID_INPUT', 'A render snapshot is limited to 500000 characters of editor JSON.')
    }
    try { parseNativeEditorDocument(input.content.doc) }
    catch { return fail(reply, 400, 'INVALID_INPUT', 'content.doc must be a valid editor document.') }

    return { html: tiptapToHtml(input.content, { title: input.title }) }
  })
}
