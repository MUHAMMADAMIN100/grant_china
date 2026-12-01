/**
 * 26.11.2026 — клиент OpenAI для ИИ, отвечающего клиентам в Instagram
 * (решение владельца: ИИ в Direct — на OpenAI, помощник сотрудников остаётся
 * на Gemini).
 *
 * Без SDK — правило проекта не добавлять зависимостей; нам нужны два запроса:
 *  - POST /chat/completions — ответ строго по JSON-схеме (Structured Outputs);
 *  - POST /audio/transcriptions — расшифровка голосового клиента: текстовые
 *    GPT аудио не принимают, поэтому голосовое сначала превращается в текст.
 *
 * OPENAI_API_URL — только для проверок (подменный сервер). Ключ — в заголовке.
 */
import type { GeminiTurn } from './gemini';

export class OpenAiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** error.code OpenAI: insufficient_quota, model_not_found, rate_limit_exceeded… */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'OpenAiError';
  }
}

const base = () => (process.env.OPENAI_API_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');

async function request(path: string, init: { apiKey: string; json?: unknown; form?: FormData; timeoutSec: number }): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutSec * 1000);
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${init.apiKey}`, ...(init.json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: init.json !== undefined ? JSON.stringify(init.json) : init.form,
      signal: ctrl.signal,
    });
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new OpenAiError('Превышено время ожидания ответа', 504);
    throw new OpenAiError(`Нет связи с OpenAI: ${e?.message ?? e}`, 502);
  } finally {
    clearTimeout(timer);
  }
  const raw = await res.text();
  let body: any = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    if (!res.ok) throw new OpenAiError(raw.slice(0, 300) || `HTTP ${res.status}`, res.status);
    throw new OpenAiError('OpenAI вернул неожиданный ответ', res.status);
  }
  if (!res.ok) {
    // OpenAI в тексте ошибки показывает кусок ключа («Incorrect API key provided: sk-…») — в журнал и CRM он не попадает.
    const message = String(body?.error?.message || `HTTP ${res.status}`).replace(/sk-[A-Za-z0-9_*\-]+/g, 'sk-…');
    throw new OpenAiError(message, res.status, body?.error?.code ?? body?.error?.type ?? null);
  }
  return body;
}

export interface OpenAiChatRequest {
  model: string;
  apiKey: string;
  system: string;
  /** Те же реплики, что у Gemini: 'model' — это наш ответ (assistant). Медиа — только картинки. */
  turns: GeminiTurn[];
  /** JSON-схема ответа (strict: все поля обязательны, лишних нет). */
  schema: Record<string, unknown>;
  maxOutputTokens: number;
  timeoutSec: number;
  /** Для «думающих» моделей (gpt-5…): low — быстро и достаточно умно для переписки. */
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
}

export interface OpenAiChatResult {
  text: string;
  /** Модель отказалась отвечать по своим правилам. */
  refusal: string | null;
  model: string;
  finishReason: string;
  inputTokens: number;
  outputTokens: number;
}

/** У «думающих» моделей нет temperature, зато есть reasoning_effort; у gpt-4.x — наоборот. */
const isReasoningModel = (model: string) => /^(gpt-5|o\d)/i.test(model);

export async function callOpenAiChat(req: OpenAiChatRequest): Promise<OpenAiChatResult> {
  const messages = [
    { role: 'system', content: req.system },
    ...req.turns.map((t) => {
      if (t.role === 'model') return { role: 'assistant', content: t.text };
      const images = (t.media ?? []).filter((m) => m.mimeType.startsWith('image/'));
      if (!images.length) return { role: 'user', content: t.text };
      return {
        role: 'user',
        content: [
          { type: 'text', text: t.text },
          ...images.map((m) => ({ type: 'image_url', image_url: { url: `data:${m.mimeType};base64,${m.data}`, detail: 'low' } })),
        ],
      };
    }),
  ];
  const body: Record<string, unknown> = {
    model: req.model,
    messages,
    response_format: { type: 'json_schema', json_schema: { name: 'ai_reply', strict: true, schema: req.schema } },
    max_completion_tokens: req.maxOutputTokens,
  };
  if (isReasoningModel(req.model) && req.reasoningEffort) body.reasoning_effort = req.reasoningEffort;
  let res: any;
  try {
    res = await request('/chat/completions', { apiKey: req.apiKey, json: body, timeoutSec: req.timeoutSec });
  } catch (e) {
    // Модель не знает reasoning_effort (новое имя модели, другая серия) — повторяем без него.
    if (e instanceof OpenAiError && e.status === 400 && body.reasoning_effort && /reasoning_effort/i.test(e.message)) {
      delete body.reasoning_effort;
      res = await request('/chat/completions', { apiKey: req.apiKey, json: body, timeoutSec: req.timeoutSec });
    } else throw e;
  }
  const choice = res?.choices?.[0];
  return {
    text: typeof choice?.message?.content === 'string' ? choice.message.content : '',
    refusal: typeof choice?.message?.refusal === 'string' && choice.message.refusal ? choice.message.refusal : null,
    model: res?.model || req.model,
    finishReason: choice?.finish_reason || 'stop',
    inputTokens: Number(res?.usage?.prompt_tokens ?? 0),
    outputTokens: Number(res?.usage?.completion_tokens ?? 0),
  };
}

/** Расшифровка голосового (WAV) в текст. Пустая строка — речи не разобрано. */
export async function transcribeOpenAi(req: { apiKey: string; model: string; audio: Buffer; fileName: string; mime: string; timeoutSec: number }): Promise<string> {
  const form = new FormData();
  form.append('model', req.model);
  form.append('file', new Blob([new Uint8Array(req.audio)], { type: req.mime }), req.fileName);
  const res = await request('/audio/transcriptions', { apiKey: req.apiKey, form, timeoutSec: req.timeoutSec });
  return typeof res?.text === 'string' ? res.text.trim() : '';
}
