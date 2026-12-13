/**
 * A deliberately small error vocabulary.
 *
 * Upstream bodies are never forwarded: they can contain prompts, provider
 * metadata, or an echo of the Authorization header. The route logs only a
 * stable code, and the browser receives one of these safe Chinese messages.
 */
export type AiFailureCode =
  | 'AI_UNAVAILABLE'
  | 'AI_IMAGE_UNAVAILABLE'
  | 'AI_TOOLS_UNAVAILABLE'
  | 'AI_IMAGE_EDIT_UNAVAILABLE'
  | 'AI_RATE_LIMITED'
  | 'AI_UPSTREAM_AUTH'
  | 'AI_UPSTREAM_ERROR'
  | 'AI_TIMEOUT'
  | 'AI_ABORTED'
  | 'AI_INVALID_RESPONSE'
  | 'AI_TRUNCATED'
  | 'AI_OUTPUT_TOO_LARGE'
  | 'AI_CONFIG_INVALID'

export class AiFailure extends Error {
  readonly code: AiFailureCode
  readonly httpStatus: number
  readonly clientMessage: string

  constructor(code: AiFailureCode, httpStatus: number, clientMessage: string) {
    super(code)
    this.name = 'AiFailure'
    this.code = code
    this.httpStatus = httpStatus
    this.clientMessage = clientMessage
  }
}

const MESSAGES: Record<AiFailureCode, string> = {
  AI_UNAVAILABLE: 'AI 助手尚未配置，请联系管理员。',
  AI_IMAGE_UNAVAILABLE: '当前部署没有启用插图生成，请改用对话模式。',
  AI_TOOLS_UNAVAILABLE: '当前部署没有启用联网搜索或文件分析，请联系管理员。',
  AI_IMAGE_EDIT_UNAVAILABLE: '当前部署没有启用图片编辑，请联系管理员。',
  AI_RATE_LIMITED: 'AI 服务请求过于频繁，请稍后再试。',
  AI_UPSTREAM_AUTH: 'AI 服务凭据无效，请联系管理员检查配置。',
  AI_UPSTREAM_ERROR: 'AI 服务暂时不可用，请稍后重试。',
  AI_TIMEOUT: 'AI 服务响应超时，请稍后重试。',
  AI_ABORTED: '请求已停止。',
  AI_INVALID_RESPONSE: 'AI 服务返回了无法识别的内容，请重试。',
  AI_TRUNCATED: 'AI 输出不完整，请重试。',
  AI_OUTPUT_TOO_LARGE: 'AI 输出过长，已停止生成。',
  AI_CONFIG_INVALID: 'AI 服务配置无效，请联系管理员。',
}

export function aiFailure(code: AiFailureCode, httpStatus = 502): AiFailure {
  return new AiFailure(code, httpStatus, MESSAGES[code])
}

/** Map an AbortSignal reason to a safe failure without inspecting provider data. */
export function abortFailure(timedOut: boolean): AiFailure {
  return aiFailure(timedOut ? 'AI_TIMEOUT' : 'AI_ABORTED')
}

/** True when a fetch/stream error was caused by an abort rather than a protocol bug. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}
