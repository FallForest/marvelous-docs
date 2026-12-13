/**
 * Pure lexical terms for ranking private project context.
 *
 * The same tokenisation is used by the project source loader and by cross-chat
 * project memory. Keeping it here means both rank a query against titles and
 * text with the same Han bigrams and Latin words, and neither needs a database
 * or an AI provider to do it.
 */

export const PROJECT_CONTEXT_TERM_LIMIT = 40

/** Ordinary English function words that carry no retrieval signal. */
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is',
  'it', 'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were', 'with',
])

/**
 * Extra Latin words ignored only when the caller needs a positive signal.
 * They are common greetings, requests, and question framing: matching them
 * against a transcript would recall an unrelated conversation.
 */
const GENERIC_LATIN = new Set([
  'hello', 'hi', 'hey', 'please', 'kindly', 'thanks', 'thank', 'ok', 'okay',
  'yes', 'no', 'maybe', 'just', 'help', 'tell', 'show', 'give', 'make', 'write',
  'explain', 'what', 'how', 'why', 'when', 'where', 'who', 'which', 'this',
  'that', 'these', 'those', 'my', 'your', 'our', 'their', 'its', 'me', 'you',
  'we', 'they', 'he', 'she', 'i', 'can', 'could', 'would', 'should', 'will',
  'do', 'does', 'did', 'have', 'has', 'had', 'not', 'so', 'but', 'if', 'then',
  'than', 'too', 'very', 'really', 'about', 'into', 'over', 'under', 'again',
  'also', 'more', 'most', 'some', 'any', 'all', 'each', 'every', 'other',
  'another',
])

/**
 * Common Chinese greetings, pronouns, question framing and ordinary prose.
 *
 * The extractor emits Han bigrams, so most entries are two characters; the
 * one-character entries cover a Han run that is exactly one character long.
 */
const GENERIC_HAN = new Set([
  // Greetings and acknowledgements.
  '你好', '您好', '大家好', '谢谢', '多谢', '感谢', '再见', '拜拜', '好的',
  '好吧', '嗯嗯', '哈哈', '呵呵', '嘿嘿',
  // Pronouns, determiners and demonstratives.
  '我们', '你们', '他们', '她们', '它们', '我的', '你的', '他的', '她的',
  '它的', '自己', '大家', '这个', '那个', '这些', '那些', '这里', '那里',
  '哪个', '哪些', '什么', '谁', '别的', '其他',
  // Question and request framing.
  '怎么', '怎样', '如何', '为何', '为什么', '是否', '可以', '能否', '能不',
  '不能', '需要', '应该', '能够', '可能', '请问', '请帮', '帮我', '帮忙',
  '麻烦', '告诉', '看看', '说说', '讲讲', '一下', '一点', '一些', '一个',
  '几个', '多少', '是不是', '好不好', '行不行', '对不对', '能不能',
  '可不可以', '怎么办', '怎么样', '干什么', '做什么',
  // Connectives and ordinary prose.
  '然后', '但是', '因为', '所以', '如果', '还是', '或者', '以及', '就是',
  '不是', '没有', '已经', '现在', '今天', '明天', '昨天', '刚才', '真的',
  '非常', '其实', '当然', '只是', '这样', '那样', '一样', '关于', '对于',
  '根据', '通过', '进行', '开始', '结束', '内容', '东西', '问题', '事情',
  '方面', '情况', '时候', '地方', '方式', '方法', '部分', '有些', '很多',
  '所有', '任何', '每个', '一切', '上面', '下面', '里面', '外面',
  // One-character function words and generic request verbs.
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '是', '在', '有',
  '和', '与', '或', '及', '而', '但', '就', '也', '都', '很', '太', '再',
  '又', '还', '我', '你', '他', '她', '它', '这', '那', '哪', '谁', '请',
  '帮', '写', '说', '看', '做', '要', '能', '会', '把', '被', '给', '对',
  '从', '向', '到', '让', '用', '以', '为', '之', '其', '此', '该', '每',
  '各', '些', '个', '上', '下', '中', '里', '外', '前', '后', '来', '去',
  '起', '过', '着', '得', '地', '所', '等', '并', '且', '则', '若', '虽',
  '已', '将', '才', '只', '更', '最', '第', '几', '多', '少', '好', '不',
  '没', '无', '非', '挺', '真', '超', '便', '却', '仍', '尚', '未', '别',
])

const HAN = /[\u3400-\u9fff]/
const LATIN_ELLIPSIS = /^[.\u2026]+$/

export type ProjectContextTermOptions = {
  /**
   * Drop common Chinese generic terms, Latin fillers and a bare ellipsis.
   * Callers that need a positive lexical signal use this; the default keeps
   * the historical tokenisation used for uploaded project sources.
   */
  meaningful?: boolean
  /** Maximum number of distinct terms kept; defaults to 40. */
  limit?: number
}

/** Whether one extracted term is specific enough to retrieve on its own. */
export function isMeaningfulProjectTerm(term: string): boolean {
  if (!term || LATIN_ELLIPSIS.test(term)) return false
  return !GENERIC_HAN.has(term) && !GENERIC_LATIN.has(term)
}

/**
 * Extract ranked terms from a query.
 *
 * Latin words are lowercased and stop words are dropped. Each Han run yields
 * its bigrams (or the single character when the run is one character), which
 * lets the SQL ranker match Chinese without a dictionary or a segmentation
 * extension. Duplicates are removed from the end so the most recently written
 * mention survives, and the result is capped.
 */
export function projectContextTerms(
  query: string,
  options: ProjectContextTermOptions = {},
): string[] {
  const meaningful = options.meaningful === true
  const limit = Math.max(1, Math.min(options.limit ?? PROJECT_CONTEXT_TERM_LIMIT, 200))
  const terms: string[] = []

  for (const match of query.toLowerCase().matchAll(/[\u3400-\u9fff]+|[a-z0-9]{2,}/g)) {
    const token = match[0]
    if (!HAN.test(token)) {
      if (STOP_WORDS.has(token)) continue
      if (meaningful && !isMeaningfulProjectTerm(token)) continue
      terms.push(token)
      continue
    }
    const chars = [...token]
    if (chars.length === 1) {
      const term = chars[0]!
      if (!meaningful || isMeaningfulProjectTerm(term)) terms.push(term)
      continue
    }
    for (let index = 0; index < chars.length - 1; index += 1) {
      const term = chars[index]! + chars[index + 1]!
      if (meaningful && !isMeaningfulProjectTerm(term)) continue
      terms.push(term)
    }
  }

  const seen = new Set<string>()
  const latest: string[] = []
  for (let index = terms.length - 1; index >= 0 && latest.length < limit; index -= 1) {
    const term = terms[index]!
    if (seen.has(term)) continue
    seen.add(term)
    latest.push(term)
  }
  return latest
}