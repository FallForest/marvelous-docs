/**
 * Process configuration, resolved once at startup.
 *
 * Every environment variable the API reads is listed here so a deployment can
 * be audited from one file instead of by grepping process.env.
 */

import { DEFAULT_RETENTION_DAYS, resolveRetentionDays } from '../lib/trash.js'

const environment = process.env.NODE_ENV || 'development'
const configuredSecret = process.env.JWT_SECRET?.trim()
const defaultJwtSecret = 'development-only-change-this-secret'
const hasStrongJwtSecret = Boolean(configuredSecret && configuredSecret.length >= 32 && configuredSecret !== defaultJwtSecret)

const historyDuration = (value: string | undefined, fallback: number) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 1000 && parsed <= 24 * 60 * 60 * 1000 ? Math.floor(parsed) : fallback
}

/** AI calls are slow by nature, but never unbounded. */
const aiDuration = (value: string | undefined, fallback: number) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 10_000 && parsed <= 5 * 60 * 1000 ? Math.floor(parsed) : fallback
}

if (environment === 'production' && (!configuredSecret || configuredSecret.length < 32)) {
  console.error('JWT_SECRET must be configured with at least 32 characters when NODE_ENV=production.')
  process.exit(1)
}

export const config = {
  environment,
  jwtSecret: configuredSecret || defaultJwtSecret,
  hasStrongJwtSecret,
  port: Number(process.env.PORT || 3000),
  collabPort: Number(process.env.COLLAB_PORT || 1234),
  host: process.env.HOST || '0.0.0.0',
  uploadDir: process.env.UPLOAD_DIR || '/data/uploads',
  appVersion: process.env.APP_VERSION || '0.1.0',
  updateManifestUrl: process.env.UPDATE_MANIFEST_URL?.trim() || '',
  updateAgentUrl: process.env.UPDATE_AGENT_URL?.trim() || '',
  updateAgentToken: process.env.UPDATE_AGENT_TOKEN?.trim() || '',
  corsOrigins: (process.env.CORS_ORIGIN || '').split(',').map((value) => value.trim()).filter(Boolean),
  /**
   * Whether `request.ip` may be read from `X-Forwarded-For`.
   *
   * The documented deployment never publishes the API ports: Caddy terminates TLS
   * and nginx proxies `/api`, setting `X-Forwarded-For` itself. Without this the
   * address is the nginx container, every login failure lands in one shared bucket,
   * and ten mistakes lock the whole workspace out.
   *
   * It stays configurable because trusting the header is only safe behind a proxy
   * that overwrites it. A deployment that exposes the API directly must set
   * `TRUST_PROXY=false`, or a client can claim any address it likes.
   */
  trustProxy: process.env.TRUST_PROXY?.trim() !== 'false',
  /**
   * How long a soft-deleted document stays recoverable. Zero-day retention made
   * the bin grow without bound, so the value is clamped to a sane window and
   * unset/invalid input falls back to the documented default.
   */
  trashRetentionDays: resolveRetentionDays(process.env.TRASH_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS),
  /** How often the retention sweep runs. A quarter hour keeps the bin current. */
  trashSweepIntervalMs: 15 * 60 * 1000,
  /** Durable current-state saves stay at 500ms; history uses separate clocks. */
  historyIdleMs: historyDuration(process.env.HISTORY_IDLE_MS, 2 * 60 * 1000),
  historyIntervalMs: historyDuration(process.env.HISTORY_INTERVAL_MS, 10 * 60 * 1000),
  bootstrap: {
    email: process.env.BOOTSTRAP_ADMIN_EMAIL || process.env.ADMIN_EMAIL || '',
    password: process.env.BOOTSTRAP_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '',
    name: process.env.BOOTSTRAP_ADMIN_NAME || process.env.ADMIN_NAME || 'Administrator',
  },
  /**
   * Optional OpenAI-compatible AI assistant.
   *
   * The browser never supplies a URL, key, or model: it posts only a mode and
   * conversation. Base URLs, credentials, and model names are resolved here so
   * a compromised client cannot point the server at another host or read the
   * configured secret back out.
   *
   * The image endpoint is deliberately allowed to be absent. Chat-only setups
   * leave `AI_IMAGE_MODEL` empty and the assistant hides illustration actions.
   */
  ai: {
    baseUrl: process.env.AI_API_BASE_URL?.trim() || '',
    apiKey: process.env.AI_API_KEY?.trim() || '',
    chatModel: process.env.AI_CHAT_MODEL?.trim() || '',
    /**
     * Optional picker entries: exact model names, separated by commas, sharing
     * the chat base URL and key. AI_CHAT_MODEL remains the default and is
     * always included in the effective allowlist by `configuredChatModels`.
     */
    chatModels: (process.env.AI_CHAT_MODELS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    /**
     * Optional Responses API model. It reuses the chat base URL and key, so a
     * deployment can keep plain Chat Completions and still opt into hosted web
     * search or request-scoped file input by setting only this model name.
     */
    responsesModel: process.env.AI_RESPONSES_MODEL?.trim() || '',
    imageBaseUrl: process.env.AI_IMAGE_API_BASE_URL?.trim() || '',
    imageApiKey: process.env.AI_IMAGE_API_KEY?.trim() || '',
    imageModel: process.env.AI_IMAGE_MODEL?.trim() || '',
    /** Explicit opt-in for the image upstream's `/images/edits` endpoint. */
    imageEditEnabled: process.env.AI_IMAGE_EDIT_ENABLED?.trim().toLowerCase() === 'true',
    /**
     * Opt-in streaming previews for generated and edited images.
     *
     * When enabled, partial frames from a streaming image upstream are forwarded
     * to the browser while it waits, instead of showing only the final picture.
     * It stays off unless the deployment asks for it: not every compatible
     * upstream streams partials, and those frames are extra traffic that is
     * always discarded rather than persisted.
     */
    imagePreviewEnabled: process.env.AI_IMAGE_PREVIEW_ENABLED?.trim().toLowerCase() === 'true',
    /**
     * Optional Realtime voice, opt-in by configuring AI_REALTIME_MODEL. The
     * browser only receives an SDP answer; the upstream URL and credential stay
     * here, so a client can neither redirect the proxy nor read the key. The
     * dedicated base URL/key are optional and fall back to the chat pair.
     */
    voice: {
      baseUrl: process.env.AI_REALTIME_API_BASE_URL?.trim() || process.env.AI_API_BASE_URL?.trim() || '',
      apiKey: process.env.AI_REALTIME_API_KEY?.trim() || process.env.AI_API_KEY?.trim() || '',
      model: process.env.AI_REALTIME_MODEL?.trim() || '',
      voice: process.env.AI_REALTIME_VOICE?.trim() || 'alloy',
      transcriptionModel: process.env.AI_REALTIME_TRANSCRIPTION_MODEL?.trim() || '',
    },
    timeoutMs: aiDuration(process.env.AI_TIMEOUT_MS, 120_000),
    classifierTimeoutMs: aiDuration(process.env.AI_CLASSIFIER_TIMEOUT_MS, 10_000),
  },
}
