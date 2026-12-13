// `markdown-it` is an `export =` module. The named import is the one the runtime
// actually exposes (`lib/index.mjs` exports the class and `default`), and the
// default import is kept for bundler/resolver interop, so this file works under
// both `moduleResolution` styles. Type-only imports are erased at runtime.
import MarkdownItDefault from 'markdown-it'
import { installAssistantMath } from './markdown-math'
import { parseQuizSpec } from './quiz'
import { parseVisualSpec } from './visual'
import type { AiQuiz } from './quiz'
import type { AiVisual } from './types'

/**
 * The assistant's Markdown renderer.
 *
 * Security is a configuration choice, not a sanitizer afterthought:
 *   - `html: false` means raw HTML is escaped as text;
 *   - every Markdown image is dropped, so a model cannot make the browser
 *     fetch a remote image and leak the reader's IP/referrer;
 *   - links keep markdown-it's protocol validation (`javascript:` is rejected)
 *     and open in a new tab with `noopener noreferrer`.
 *
 * The only HTML that reaches `dangerouslySetInnerHTML` is produced by this
 * renderer. Visual JSON is never HTML: it is replaced by React/CSS figures.
 * Code is never HTML either: see the code-slot rules below.
 */
const md = new MarkdownItDefault({
  html: false,
  linkify: true,
  breaks: true,
  typographer: false,
})

// Math is installed before any rule below is overridden. The plugin owns the
// inline `$…$` and block `$$…$$` rules and wraps its output in the
// `.ai-math-inline` / `.ai-math-display` classes that `styles/ai-math.css`
// sizes; the fence and link overrides that follow are the ones that must win
// for every other token, so the install order is deliberate rather than
// incidental.
installAssistantMath(md)

/**
 * One code token lifted out of the rendered HTML.
 *
 * `text` is `token.content` verbatim: no escaping, trimming or placeholder
 * encoding, so indentation and blank lines survive for display and copying.
 * `language` is a sanitized plain token, never markup: the shared code card
 * renders it in its own fixed-size chip rather than letting it choose any CSS.
 */
export type AssistantCodeBlock = {
  readonly text: string
  readonly language: string
}

/** The longest language label the card's chip can show without growing. */
const MAX_CODE_LANGUAGE_CHARS = 32

/**
 * The only HTML a code token contributes: an inert, fixed placeholder carrying
 * a numeric index into `AssistantMarkdownSegment.codeBlocks`. No source text,
 * language string, button or wrapper is encoded here, so model output can never
 * be re-parsed as markup and there is no toolbar to duplicate. The segment's
 * consumer mounts the shared editor `CodeBlockCard` at this position.
 */
const CODE_SLOT_HTML = (index: number) => `<div data-assistant-code-block="${index}"></div>`

/**
 * The neutral text an unclosed `ai-quiz` fence shows while it streams.
 *
 * The question, choices and explanation are deliberately absent: the closing
 * fence may already be in the buffer with the answer inside it, so showing the
 * body would spoil the practice card.
 */
const QUIZ_PENDING_TEXT = '题目正在生成…'

/** A single code token, escaped nowhere and passed through untouched. */
type AssistantRenderEnv = {
  codeBlocks: AssistantCodeBlock[]
  lines: readonly string[]
}

const EMPTY_CODE_ENV: AssistantRenderEnv = { codeBlocks: [], lines: [] }

function codeEnv(environment: unknown): AssistantRenderEnv {
  const candidate = environment as Partial<AssistantRenderEnv> | null | undefined
  if (candidate && Array.isArray(candidate.codeBlocks) && Array.isArray(candidate.lines)) {
    return candidate as AssistantRenderEnv
  }
  return EMPTY_CODE_ENV
}

function codeSlot(environment: unknown, text: string, language: string): string {
  const env = codeEnv(environment)
  const index = env.codeBlocks.length
  env.codeBlocks.push({ text, language })
  return CODE_SLOT_HTML(index)
}

/**
 * Read the language from a fence info string as a plain bounded token.
 *
 * `info` is `langName langAttrs`; only the first word is the language. Entity
 * references are unescaped first (markdown-it stores them escaped), then the
 * value is reduced to `[A-Za-z0-9+#._-]` and capped, so an info string such as
 * `ts"><img onerror=…>` contributes `tsimgonerror` at most. Quotes, angle
 * brackets, slashes and whitespace can never reach an attribute or selector.
 */
function sanitizeCodeLanguage(info: string): string {
  if (!info) return ''
  const first = md.utils.unescapeAll(info).trim().split(/\s+/)[0] ?? ''
  return first.replace(/[^A-Za-z0-9+#._-]/g, '').slice(0, MAX_CODE_LANGUAGE_CHARS)
}

function isVisualFence(info: string): boolean {
  return info.trim().split(/\s+/)[0]?.toLowerCase() === 'ai-visual'
}

function isQuizFence(info: string): boolean {
  return info.trim().split(/\s+/)[0]?.toLowerCase() === 'ai-quiz'
}

/**
 * The fence marker on one source line, after container prefixes are removed.
 *
 * A fence can sit inside any depth of blockquote or list item, so `>` markers
 * and list indentation are stripped before the marker is read. Returning only
 * a real, line-closing marker keeps a content line that merely starts with a
 * backtick from counting as the end of the block.
 */
function fenceMarkerOn(line: string): string | null {
  const stripped = line.replace(/^(?:[ \t]*>[ \t]?)*/, '')
  const match = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/.exec(stripped)
  return match ? match[1] ?? null : null
}

/**
 * Tell whether a fence token's mapped range actually ends in a closing fence.
 *
 * `token.map` is `[start, end)` for every fence, but an unclosed fence at the
 * end of a stream also runs to EOF. Only the source line can distinguish the
 * two: the last line in the map must close with the same marker character and
 * at least the opening length. `token.markup` is markdown-it's own record of
 * the opening marker, so nested fences are compared against what was actually
 * typed rather than a re-read of the first line.
 */
function isFenceClosed(
  token: { markup: string; map: [number, number] | null },
  lines: readonly string[],
): boolean {
  if (!token.map) return false
  const [start, end] = token.map
  let opening = token.markup || ''
  if (!opening) {
    const stripped = (lines[start] ?? '').replace(/^(?:[ \t]*>[ \t]?)*/, '')
    opening = /^[ \t]*(`{3,}|~{3,})/.exec(stripped)?.[1] ?? ''
  }
  if (!opening) return false
  const closing = fenceMarkerOn(lines[end - 1] ?? '')
  return !!closing && closing[0] === opening[0] && closing.length >= opening.length
}

/**
 * Every fenced and indented code block becomes an inert slot, at every nesting
 * depth, because both token types pass through these two rules with the same
 * environment collector: blockquotes and list items keep their own markup and
 * ordering, and the slots are numbered in render order across the chunk.
 */
md.renderer.rules.fence = (tokens, index, _options, environment) => {
  const token = tokens[index]
  if (!token) return ''
  // A streaming `ai-quiz` fence is not a card yet. Its partial JSON may already
  // contain the answer and explanation, so it is replaced by neutral static
  // text until the closing fence arrives. The card still renders it as code;
  // only the body is withheld.
  const pending = isQuizFence(token.info) && !isFenceClosed(token, codeEnv(environment).lines)
  return codeSlot(
    environment,
    pending ? QUIZ_PENDING_TEXT : token.content,
    sanitizeCodeLanguage(token.info),
  )
}

// An indented code block has no info string, so its language is empty and the
// card shows its plain variant.
md.renderer.rules.code_block = (tokens, index, _options, environment) => {
  const token = tokens[index]
  if (!token) return ''
  return codeSlot(environment, token.content, '')
}

// Markdown images are intentionally invisible. The assistant must use the
// image mode (or a validated ai-visual figure) instead of remote embeds.
md.renderer.rules.image = () => ''

md.renderer.rules.link_open = (tokens, index, options, _environment, self) => {
  const token = tokens[index]
  const href = token?.attrGet('href') || ''
  if (token && /^https?:/i.test(href)) {
    token.attrSet('target', '_blank')
    token.attrSet('rel', 'noopener noreferrer')
  }
  // The stock link_open rule is just renderToken; there is no custom anchor
  // markup to preserve. Rendering the token here keeps attributes escaped by
  // markdown-it's own renderer.
  return self.renderToken(tokens, index, options)
}

/**
 * A Markdown table is wrapped in one fixed shell:
 *
 *   <figure class="ai-answer-table">
 *     <div class="ai-answer-table-toolbar" role="group" aria-label="表格操作">
 *       …copy / expand buttons…
 *     </div>
 *     <div class="ai-answer-table-scroll" tabindex="0" role="region" aria-label="表格内容">
 *       <table>…</table>
 *     </div>
 *   </figure>
 *
 * Only the wrapper is fixed markup. The table itself still comes from
 * markdown-it's `table_open`/`table_close` tokens through `renderToken`, so
 * alignment styles, inline cell content and escaping keep the stock rules.
 * The action buttons carry no payload: the delegated React handler reads the
 * nearest table, never an attribute.
 */
const TABLE_OPEN_HTML = '<figure class="ai-answer-table"><div class="ai-answer-table-toolbar" role="group" aria-label="表格操作"><button type="button" data-ai-table-action="copy">复制表格</button><button type="button" data-ai-table-action="expand" aria-haspopup="dialog">展开表格</button></div><div class="ai-answer-table-scroll" tabindex="0" role="region" aria-label="表格内容">'

md.renderer.rules.table_open = (tokens, index, options, _environment, self) =>
  TABLE_OPEN_HTML + self.renderToken(tokens, index, options)

md.renderer.rules.table_close = (tokens, index, options, _environment, self) =>
  self.renderToken(tokens, index, options) + '</div></figure>\n'

// Table headers are column headers by construction; the scope only helps
// assistive technology and does not touch the alignment style.
md.renderer.rules.th_open = (tokens, index, options, _environment, self) => {
  const token = tokens[index]
  if (token && !token.attrGet('scope')) token.attrSet('scope', 'col')
  return self.renderToken(tokens, index, options)
}

/** A practice card lifted out of a closed, validated `ai-quiz` fence. */
export type AssistantQuizSegment = { kind: 'quiz'; quiz: AiQuiz }

/**
 * One Markdown chunk of an answer.
 *
 * `html` is sanitized Markdown; every code token in it is an inert slot whose
 * text and language live in `codeBlocks`, in render order. The field is absent
 * (rather than empty) when the chunk has no code, so consumers can cheaply
 * tell the common case apart.
 */
export type AssistantMarkdownSegment = {
  kind: 'markdown'
  html: string
  codeBlocks?: readonly AssistantCodeBlock[]
}

export type AssistantRenderSegment =
  | AssistantMarkdownSegment
  | { kind: 'visual'; visual: AiVisual }
  | AssistantQuizSegment

/**
 * The one path every Markdown chunk is rendered through — the whole answer, a
 * chunk between cards, and an inert fallback alike. A fresh collector per
 * chunk keeps slot indices local to the segment that owns the HTML.
 */
function renderMarkdownChunk(source: string): AssistantMarkdownSegment {
  const env: AssistantRenderEnv = { codeBlocks: [], lines: source.split('\n') }
  const html = md.render(source, env)
  return env.codeBlocks.length
    ? { kind: 'markdown', html, codeBlocks: env.codeBlocks }
    : { kind: 'markdown', html }
}

type AssistantCardBlock =
  | { kind: 'visual'; start: number; end: number; spec: AiVisual }
  | { kind: 'quiz'; start: number; end: number; quiz: AiQuiz }

/**
 * Split assistant output into ordinary Markdown, validated visual figures and
 * validated practice cards.
 *
 * Only a validated visual or a closed, validated quiz fence is lifted out.
 * Everything else is left in place and rendered by the ordinary Markdown path:
 * an invalid visual or quiz fence survives as an inert code slot showing its
 * exact source, a fence inside a list or blockquote keeps its container, and an
 * unclosed `ai-quiz` fence keeps its slot but not its streamed body.
 */
export function parseAssistantMarkdown(source: string): AssistantRenderSegment[] {
  if (!source) return []
  const text = source.replace(/\r\n/g, '\n')
  const tokens = md.parse(text, {})
  const lines = text.split('\n')
  const blocks: AssistantCardBlock[] = []

  for (const token of tokens) {
    if (token.type !== 'fence' || !token.map) continue
    const [start, end] = token.map
    if (isVisualFence(token.info)) {
      const spec = parseVisualSpec(token.content)
      if (spec) blocks.push({ kind: 'visual', start, end, spec })
    } else if (isQuizFence(token.info)) {
      // A closed fence whose JSON is invalid stays a code block; an unclosed
      // fence is never turned into a card and never echoes its body.
      const quiz = isFenceClosed(token, lines) ? parseQuizSpec(token.content) : null
      if (quiz) blocks.push({ kind: 'quiz', start, end, quiz })
    }
  }

  if (!blocks.length) return [renderMarkdownChunk(text)]

  const segments: AssistantRenderSegment[] = []
  let cursor = 0
  for (const block of blocks) {
    if (block.start < cursor) continue
    const before = lines.slice(cursor, block.start).join('\n')
    if (before.trim()) segments.push(renderMarkdownChunk(before))

    segments.push(block.kind === 'visual'
      ? { kind: 'visual', visual: block.spec }
      : { kind: 'quiz', quiz: block.quiz })

    cursor = block.end
  }
  const after = lines.slice(cursor).join('\n')
  if (after.trim()) segments.push(renderMarkdownChunk(after))
  return segments
}

/**
 * Prepare the assistant's answer for speech using the same Markdown grammar as
 * the renderer. Code cards and quiz payloads are presentation artifacts, so
 * their source is deliberately omitted; validated visual titles remain useful
 * context for a figure without exposing its JSON.
 */
export function assistantSpeechText(markdown: string): string {
  if (!markdown) return ''
  const tokens = md.parse(markdown.replace(/\r\n/g, '\n'), {})
  const parts: string[] = []

  const cleanSpeech = (value: string) => value
    .replace(/<\s*(script|style|iframe|object|svg|math)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?，。；：！？、])/g, '$1')
    .trim()

  for (const token of tokens) {
    if (token.type === 'fence' || token.type === 'code_block') {
      if (token.type === 'fence' && isVisualFence(token.info)) {
        const visual = parseVisualSpec(token.content)
        const title = visual?.title ? cleanSpeech(visual.title) : ''
        if (title) parts.push(title)
      }
      continue
    }
    if (token.type === 'html_block') continue
    if (token.type !== 'inline' || !token.children) continue

    const words: string[] = []
    let linkHref = ''
    for (const child of token.children) {
      if (child.type === 'link_open') {
        linkHref = child.attrGet('href') ?? ''
      } else if (child.type === 'link_close') {
        linkHref = ''
      } else if (child.type === 'text' || child.type === 'code_inline') {
        const value = child.content.trim()
        const hrefLabel = linkHref.replace(/^https?:\/\//i, '')
        if (!value || /^(?:https?:\/\/|www\.)\S+$/i.test(value)
          || (linkHref && (value === linkHref || value === hrefLabel))) continue
        words.push(child.content)
      } else if (child.type === 'softbreak' || child.type === 'hardbreak') {
        words.push(' ')
      }
      // Raw HTML, image alt payloads, math markup and renderer-only tokens are
      // intentionally ignored. Link labels are ordinary text children above.
    }
    const paragraph = cleanSpeech(words.join(''))
    if (paragraph) parts.push(paragraph)
  }

  return parts.join('\n').replace(/\n{2,}/g, '\n').trim()
}
