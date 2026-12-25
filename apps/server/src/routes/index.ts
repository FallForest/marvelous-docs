import type { FastifyInstance } from 'fastify'
import { config } from '../core/config.js'
import { effectiveAiSettings } from '../domain/ai-provider-settings.js'
import { registerAiProviderSettingsRoutes } from './ai-provider-settings.js'
import { registerAiFileRoutes } from './ai-files.js'
import { registerAiRoutes } from './ai.js'
import { registerAiHistoryRoutes } from './ai-history.js'
import { registerAiPersonalityRoutes } from './ai-personality.js'
import { registerAiProjectMemberRoutes } from './ai-project-members.js'
import { registerAiProjectMemoryRoutes } from './ai-project-memories.js'
import { registerAiProjectSourceRoutes } from './ai-project-sources.js'
import { registerAiProjectRoutes } from './ai-projects.js'
import { registerAiShareRoutes } from './ai-shares.js'
import { registerAiSuggestionRoutes } from './ai-suggestions.js'
import { registerAiVoiceRoutes } from './ai-voice.js'
import { registerAuthRoutes } from './auth.js'
import { registerCommentRoutes } from './comments.js'
import { registerDocumentReadRoutes } from './document-reads.js'
import { registerDocumentWriteRoutes } from './document-writes.js'
import { registerExportRoutes } from './export.js'
import { registerMarkdownRoutes } from './markdown.js'
import { registerSharingRoutes } from './sharing.js'
import { registerSystemRoutes } from './system.js'
import { registerTrashRoutes } from './trash.js'
import { registerUploadRoutes } from './uploads.js'
import { registerVersionRoutes } from './versions.js'
import { registerWorkspaceRoutes } from './workspace.js'
import type { RouteDeps } from './deps.js'

/**
 * Route table.
 *
 * Order matters only in that Fastify matches literal segments before
 * parameters, so `/documents/trash` and `/documents/search` are registered
 * before `/documents/:id`.
 */
export function registerRoutes(app: FastifyInstance, deps: RouteDeps) {
  registerSystemRoutes(app, deps, effectiveAiSettings)
  registerAiProviderSettingsRoutes(app, deps)
  registerAuthRoutes(app, deps)
  registerAiRoutes(app, deps, effectiveAiSettings)
  registerAiSuggestionRoutes(app, deps)
  registerAiVoiceRoutes(app, deps, config.ai.voice)
  registerAiFileRoutes(app, deps)
  registerAiHistoryRoutes(app, deps)
  registerAiProjectRoutes(app, deps)
  registerAiProjectSourceRoutes(app, deps)
  registerAiProjectMemberRoutes(app, deps)
  registerAiProjectMemoryRoutes(app, deps, effectiveAiSettings)
  registerAiPersonalityRoutes(app, deps, effectiveAiSettings)
  registerWorkspaceRoutes(app, deps)
  registerMarkdownRoutes(app, deps)

  // Literal document paths first, then the parameterised ones.
  registerDocumentReadRoutes(app, deps)
  registerDocumentWriteRoutes(app, deps)
  registerTrashRoutes(app, deps)
  registerExportRoutes(app, deps)
  // Register the literal /shared/ai/:token family before the generic
  // /shared/:token route so public AI snapshots are not parsed as document
  // tokens.
  registerAiShareRoutes(app, deps)
  registerSharingRoutes(app, deps)
  registerCommentRoutes(app, deps)
  registerVersionRoutes(app, deps)

  registerUploadRoutes(app, deps)
}
