import { streamAiResponse } from './client';

export type AiWritingRewriteSettings = {
  token: string;
  model?: string;
  messageLimit: number;
};

const MAX_OUTPUT_CHARS = 64_000;

function plainText(value: string): string {
  return value.replace(/\r?\n/g, ' ').trim();
}

export async function requestWritingRewrite(
  settings: AiWritingRewriteSettings,
  source: string,
  instruction: string,
  signal: AbortSignal,
  onDelta: (text: string) => void,
): Promise<string> {
  if (!source.trim()) throw new Error('原文不能为空');
  if (!instruction.trim()) throw new Error('改写要求不能为空');

  const payload = JSON.stringify({ source, instruction: instruction.trim() });
  if (payload.length > settings.messageLimit) {
    throw new Error('内容过长，请缩短后重试');
  }

  let text = '';
  let completed = false;

  await streamAiResponse(
    settings.token,
    {
      mode: 'chat',
      purpose: 'rewrite',
      temporary: true,
      model: settings.model,
      messages: [{ role: 'user', content: payload }],
    },
    (event) => {
      if (event.type === 'delta') {
        text += event.text;
        if (text.length > MAX_OUTPUT_CHARS) {
          throw new Error('改写结果过长，请缩短后重试');
        }
        onDelta(text);
      } else if (event.type === 'done') {
        completed = event.finishReason === 'stop';
      } else if (event.type === 'image') {
        throw new Error('改写服务返回了图片，无法处理');
      }
    },
    signal,
  );

  signal.throwIfAborted();
  if (!completed) throw new Error('改写未完成，请重试');

  const result = plainText(text);
  if (!result) throw new Error('改写结果为空');
  return result;
}
