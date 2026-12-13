import type MarkdownIt from 'markdown-it'
import { readBlockMath, readInlineMath, renderMath } from '@marvelous-docs/document-math'

/**
 * Assistant Markdown math.
 *
 * The scanner and the KaTeX renderer live in `@marvelous-docs/document-math`,
 * shared with the editor and the server, so chat and a document formula cannot
 * disagree about what counts as math, how far it may extend, or what safe
 * markup KaTeX may return. This file only adapts markdown-it tokens to that
 * contract: the ruler hooks produce the same token types and metadata the chat
 * renderer always produced, and the renderer rules wrap the resulting HTML in
 * the long-standing `.ai-math-inline` / `.ai-math-display` classes.
 */
export function installAssistantMath(md: MarkdownIt) {
  md.inline.ruler.before('escape', 'ai_math_inline', (state, silent) => {
    const match = readInlineMath(state.src, state.pos, state.posMax)
    if (!match) return false

    if (!silent) {
      const token = state.push(match.display ? 'math_display' : 'math_inline', 'math', 0)
      token.markup = match.delimiter
      token.content = match.latex
      token.meta = { src: state.src.slice(state.pos, match.end) }
    }
    state.pos = match.end
    return true
  })

  md.block.ruler.before('fence', 'ai_math_block', (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false

    /*
     * `readBlockMath` owns delimiter choice, the scan bound, fenced-code
     * refusal and the non-empty/size checks. The caller owns indentation and
     * line extraction, exactly like the chat block rule always did: each line
     * loses its block indent and trailing whitespace, while content lines keep
     * their inner spacing.
     */
    const lineAt = (index: number) => state.src.slice(
      state.bMarks[index] + state.tShift[index],
      state.eMarks[index],
    )
    const match = readBlockMath(lineAt, startLine, endLine)
    if (!match) return false
    if (silent) return true

    const start = state.bMarks[startLine] + state.tShift[startLine]
    const token = state.push('math_block', 'math', 0)
    token.block = true
    token.markup = match.delimiter
    token.content = match.latex
    token.map = [startLine, match.endLine]
    token.meta = { src: state.src.slice(start, state.eMarks[match.endLine - 1]) }
    state.line = match.endLine
    return true
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })

  const renderFormula = (token: { content: string; block?: boolean; meta?: { src?: string } }, display: boolean) => {
    const original = token.meta?.src ?? token.content
    const html = renderMath(token.content, display)
    if (html === null) return md.utils.escapeHtml(original)
    const tag = display && token.block ? 'div' : 'span'
    return `<${tag} class="${display ? 'ai-math-display' : 'ai-math-inline'}">${html}</${tag}>`
  }

  md.renderer.rules.math_inline = (tokens, idx) => renderFormula(tokens[idx]!, false)
  md.renderer.rules.math_display = (tokens, idx) => renderFormula(tokens[idx]!, true)
  md.renderer.rules.math_block = (tokens, idx) => renderFormula(tokens[idx]!, true)
}