import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../../lib/endpoints';
import Select from '../ui/Select';

type CheckTarget = 'chat' | 'image';

interface AiStatusLike {
  available: boolean;
  chatModel: string | null;
  chatModels: string[];
  imageAvailable: boolean;
  imageModel: string | null;
}

interface AiCheckResultLike {
  ok: true;
  target: CheckTarget;
  model: string;
  latencyMs: number;
}

interface CheckOption {
  value: string;
  label: string;
}

type Result =
  | { kind: 'success'; target: CheckTarget; model: string; latencyMs: number }
  | { kind: 'error'; target: CheckTarget; message: string };

function readError(err: unknown) {
  const e = err as
    | { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown; name?: unknown }
    | null;
  const status =
    typeof e?.status === 'number'
      ? e.status
      : typeof e?.statusCode === 'number'
        ? e.statusCode
        : undefined;
  return {
    status,
    code: typeof e?.code === 'string' ? e.code.toUpperCase() : '',
    message: typeof e?.message === 'string' ? e.message : '',
    name: typeof e?.name === 'string' ? e.name : '',
  };
}

function isAbortError(err: unknown) {
  const { code, name } = readError(err);
  return name === 'AbortError' || code === 'ERR_CANCELED';
}

function isTimeout(err: unknown) {
  const { code, name, message, status } = readError(err);
  return (
    code.includes('TIMEOUT') ||
    code.includes('ECONNABORTED') ||
    name === 'TimeoutError' ||
    status === 408 ||
    status === 504 ||
    /timeout|timed out/i.test(message)
  );
}

function isNetwork(err: unknown) {
  const { code, message, name } = readError(err);
  return (
    ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET'].includes(code) ||
    (name === 'TypeError' && /fetch|network|load failed/i.test(message))
  );
}

function describeCheckError(err: unknown, target: CheckTarget) {
  const { status, code } = readError(err);
  const generic =
    target === 'chat'
      ? '对话模型检查失败：服务端返回了未预期的错误，请稍后重试。'
      : '图片模型检查失败：服务端返回了未预期的错误，请稍后重试。';

  if (isTimeout(err)) return '请求超时：服务端在预期时间内没有返回结果，请稍后重试。';
  if (isNetwork(err)) return '网络不可达：无法连接到服务端，请检查网络或服务状态。';
  if (code === 'AI_UPSTREAM_AUTH') {
    return '上游凭据被拒绝：模型提供方拒绝了服务端的凭据（HTTP 502），请核对 API Key 是否正确、是否具备所需模型的调用权限。';
  }
  if (code === 'AI_MODEL_NOT_LISTED') {
    return '图片模型列表缺失：服务商的模型列表中没有当前配置的图片模型，请确认该模型在提供方可用，或调整配置。';
  }
  if (code === 'AI_MODEL_NOT_ALLOWED') {
    return '模型未启用：所选模型不在当前部署的允许清单中，请改选已启用的模型后重试。';
  }
  if (code === 'AI_INVALID_RESPONSE' || code === 'AI_TRUNCATED') {
    return '响应异常：收到了不完整或格式不兼容的响应，请稍后重试；若持续出现，请检查模型与接口版本是否兼容。';
  }
  if (status === 401 || status === 403) {
    return '权限被拒绝或上游鉴权失败：请检查访问令牌权限，以及模型提供方的凭据配置。';
  }
  if (status === 404 || status === 405) {
    return '检查接口不可用：当前服务端未提供该检查路由，请确认前后端版本一致。';
  }
  if (status === 400 || status === 409 || status === 422) {
    return '检查项不兼容：所选模型或检查路由未被服务端接受，请更换检查项后重试。';
  }
  if (status === 429) return '上游限流：请求过于频繁，请稍后重试。';
  if (status === 503) {
    return '配置缺失：服务端尚未配置可用的模型提供方，请补充配置后再试。';
  }
  if (typeof status === 'number' && status >= 500) {
    return '上游服务错误：模型服务返回异常，请稍后重试。';
  }
  return generic;
}

function describeStatusError(err: unknown) {
  const { status } = readError(err);
  if (status === 401 || status === 403) {
    return '读取 AI 配置的权限被拒绝：请确认当前账号具有管理员权限且访问令牌有效。';
  }
  if (status === 404) return '配置接口路由不匹配：当前服务端未提供 AI 配置接口。';
  if (isTimeout(err)) return '读取 AI 配置超时，请稍后刷新重试。';
  if (isNetwork(err)) return '网络不可达：无法读取 AI 配置，请检查服务端连接。';
  if (typeof status === 'number' && status >= 500) {
    return '服务端暂时不可用，无法读取 AI 配置，请稍后重试。';
  }
  return '无法读取 AI 配置，请稍后重试。';
}

function formatLatency(ms: number) {
  if (!Number.isFinite(ms)) return '延迟未知';
  return `${Math.max(0, Math.round(ms))} ms`;
}

export default function AiConnectionCheck({ token }: { token: string }) {
  const titleId = useId();
  const [status, setStatus] = useState<AiStatusLike | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [choice, setChoice] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(false);

  const statusControllerRef = useRef<AbortController | null>(null);
  const checkControllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    // Any token change or unmount invalidates an in-flight check.
    checkControllerRef.current?.abort();
    checkControllerRef.current = null;
    inFlightRef.current = false;
    setPending(false);
    setResult(null);
    setChoice('');

    const controller = new AbortController();
    statusControllerRef.current = controller;
    let active = true;
    setStatus(null);
    setStatusError(null);
    setLoadingStatus(true);

    api
      .aiStatus(token, controller.signal)
      .then((next) => {
        if (!active || controller.signal.aborted) return;
        setStatus(next as AiStatusLike);
      })
      .catch((err: unknown) => {
        if (!active || controller.signal.aborted || isAbortError(err)) return;
        setStatusError(describeStatusError(err));
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoadingStatus(false);
      });

    return () => {
      active = false;
      controller.abort();
      checkControllerRef.current?.abort();
      checkControllerRef.current = null;
      inFlightRef.current = false;
    };
  }, [token]);

  const chatModels = status
    ? Array.from(
        new Set([
          ...(Array.isArray(status.chatModels) ? status.chatModels : []),
          ...(status.chatModel ? [status.chatModel] : []),
        ]),
      )
    : [];
  const chatAvailable = Boolean(status?.available);
  const imageAvailable = Boolean(status?.imageAvailable);

  const checkOptions: CheckOption[] = [];
  if (chatAvailable) {
    if (chatModels.length > 0) {
      chatModels.forEach((model) => {
        checkOptions.push({ value: `chat:${model}`, label: `对话模型 · ${model}` });
      });
    } else {
      checkOptions.push({ value: 'chat:', label: '对话模型 · 默认模型' });
    }
  }
  if (imageAvailable) {
    checkOptions.push({
      value: `image:${status?.imageModel ?? ''}`,
      label: `${status?.imageModel || '默认图片模型'}（图片模型列表）`,
    });
  }

  const effectiveChoice = checkOptions.some((option) => option.value === choice)
    ? choice
    : (checkOptions[0]?.value ?? '');
  const [targetPart, ...modelParts] = effectiveChoice.split(':');
  const selectedTarget = targetPart === 'image' ? 'image' : 'chat';
  const selectedModel = modelParts.join(':') || undefined;
  const canCheck = Boolean(status) && checkOptions.length > 0 && !pending;

  const runCheck = async () => {
    if (inFlightRef.current || !checkOptions.length) return;
    const target: CheckTarget = selectedTarget;
    const model = selectedModel;

    checkControllerRef.current?.abort();
    const controller = new AbortController();
    checkControllerRef.current = controller;
    inFlightRef.current = true;
    setPending(true);
    setResult(null);

    try {
      const res = (await api.aiCheck(
        token,
        target,
        model,
        controller.signal,
      )) as AiCheckResultLike;
      if (controller.signal.aborted) return;
      setResult({
        kind: 'success',
        target: res.target === 'image' ? 'image' : target,
        model: res.model || model || '默认模型',
        latencyMs: res.latencyMs,
      });
    } catch (err: unknown) {
      if (controller.signal.aborted || isAbortError(err)) return;
      setResult({ kind: 'error', target, message: describeCheckError(err, target) });
    } finally {
      if (checkControllerRef.current === controller) {
        inFlightRef.current = false;
        if (!controller.signal.aborted) setPending(false);
      }
    }
  };

  const successText =
    result?.kind === 'success'
      ? `${
          result.target === 'chat' ? '对话模型响应正常' : '图片模型已出现在服务列表'
        } · ${result.model || '默认模型'} · ${formatLatency(result.latencyMs)}`
      : '';

  return (
    <section className="admin-section" aria-labelledby={titleId} aria-busy={pending || loadingStatus}>
      <div className="admin-section-head">
        <h2 id={titleId}>AI 连接检查</h2>
      </div>
      <div className="admin-ai-check-body">
        <p>对话测试会发送一条短请求。图片检查会查询模型列表。</p>

        {loadingStatus && <p>正在读取 AI 配置…</p>}

        {statusError && (
          <p role="alert">{statusError}</p>
        )}

        {!loadingStatus && !statusError && status && !chatAvailable && !imageAvailable && (
          <p>
            配置缺失：对话与图片模型都不可用，请先在服务端完成 AI 模型配置。
          </p>
        )}

        {status && (chatAvailable || imageAvailable) && (
          <p>
            {`对话模型：${chatAvailable ? status.chatModel || chatModels[0] || '默认模型' : '未配置'}`}
            {' · '}
            {`图片模型：${imageAvailable ? status.imageModel || '默认模型' : '未配置'}`}
          </p>
        )}

        <div className="admin-ai-check-controls">
          {checkOptions.length > 1 && (
            <Select
              label="检查项"
              value={effectiveChoice}
              onValueChange={(value) => {
                setChoice(value);
                setResult(null);
              }}
              disabled={pending}
              options={checkOptions}
            />
          )}
          <button
            type="button"
            className="secondary-btn"
            onClick={runCheck}
            disabled={!canCheck}
            aria-busy={pending}
          >
            {pending ? '测试中…' : '测试连接'}
          </button>
        </div>

        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="admin-ai-check-status"
        >
          {successText}
        </div>
        <div role="alert" className="admin-ai-check-error">
          {result?.kind === 'error' ? result.message : ''}
        </div>
      </div>
    </section>
  );
}
