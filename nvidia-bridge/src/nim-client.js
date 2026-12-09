/**
 * NVIDIA NIM 流式客户端 —— 把 OpenAI 风格的 NIM SSE 转成 DSH 引擎认识的流块。
 * 纯 Node，无 DSH 依赖。引擎 src/engine/group.js 通过 deps.streamChild 调用本模块。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BASE = 'https://integrate.api.nvidia.com/v1';
// 跨平台：Windows 用 %USERPROFILE%，mac/Linux 用 $HOME
const CRED_PATH = process.env.DSH_CREDENTIALS
  || path.join(os.homedir(), '.dsh', '.credentials.yaml');

/** 读取 NVIDIA API Key：环境变量优先，其次 DSH 凭据文件。 */
export function loadNvidiaKey() {
  if (process.env.NVIDIA_API_KEY) return process.env.NVIDIA_API_KEY.trim();
  try {
    const text = fs.readFileSync(CRED_PATH, 'utf8');
    const m = text.match(/NVIDIA_API_KEY:\s*(\S+)/);
    if (m) return m[1].replace(/^["']|["']$/g, '').trim();
  } catch { /* 无凭据文件 */ }
  return '';
}

/** DSH RequestMessage.content -> OpenAI content（string 或 parts 数组）。 */
function toNimContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const p of content) {
    if (!p) continue;
    if (p.type === 'text' && typeof p.text === 'string') {
      parts.push({ type: 'text', text: p.text });
    } else if (p.type === 'image-url' || p.type === 'image_url') {
      const url = p.url || (p.image_url && p.image_url.url) || p.image;
      if (url) parts.push({ type: 'image_url', image_url: { url } });
    } else if (p.type === 'image' && (p.image || p.data)) {
      parts.push({ type: 'image_url', image_url: { url: p.image || p.data } });
    }
  }
  return parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts;
}

/** DSH messages -> NIM messages。 */
export function toNimMessages(messages) {
  const out = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || !msg.role) continue;
    const item = { role: msg.role, content: toNimContent(msg.content) };
    if (msg.name) item.name = msg.name;
    if (msg.tool_call_id) item.tool_call_id = msg.tool_call_id;
    if (Array.isArray(msg.tool_calls)) item.tool_calls = msg.tool_calls;
    out.push(item);
  }
  return out;
}

/** 把 NIM 的 HTTP 错误映射成引擎认识的 failure.code。 */
function mapHttpError(status, text) {
  const msg = String(text || '').slice(0, 400);
  if (status === 401 || status === 403) {
    return { code: 'NO_API_KEY', message: 'NVIDIA API Key 未配置或已失效（' + status + '）' };
  }
  if (status === 400 && /context|length|too long|token/i.test(msg)) {
    return { code: 'CONTEXT_WINDOW_EXCEEDED', message: '上下文超出模型窗口：' + msg };
  }
  if (status === 429) {
    return { code: 'RATE_LIMITED', message: 'NVIDIA 限流（429），稍后重试：' + msg };
  }
  if (status === 410 || status === 404) {
    return { code: 'MODEL_UNAVAILABLE', message: '模型已下线或不可用（' + status + '）：' + msg };
  }
  return { code: 'UPSTREAM_HTTP_' + status, message: 'NVIDIA 返回 ' + status + '：' + msg };
}

/**
 * 创建一个 streamChild(opts)：opts 由引擎注入（model=成员 id、messages、maxTokens、signal）。
 * 产出 DSH 流块：text-delta / reasoning-delta / tool-call-delta / usage / finish。
 */
export function createNimStreamChild(opts = {}) {
  const key = opts.key || loadNvidiaKey();
  const base = String(opts.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  return async function* streamChild(childOptions) {
    const model = childOptions && childOptions.model;
    if (!key) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_API_KEY', message: '未找到 NVIDIA API Key' } } };
      return;
    }
    const body = {
      model,
      messages: toNimMessages(childOptions && childOptions.messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    const maxTokens = Number.isFinite(childOptions && childOptions.maxTokens) && childOptions.maxTokens > 0
      ? Math.round(childOptions.maxTokens) : 0;
    if (maxTokens) body.max_tokens = maxTokens;
    if (Number.isFinite(childOptions && childOptions.temperature)) body.temperature = childOptions.temperature;
    if (Array.isArray(childOptions && childOptions.tools) && childOptions.tools.length) {
      body.tools = childOptions.tools;
      // NIM 要求 tool_choice 与 tools 同时出现；CCR 可能传 auto/none/required 或对象形式。
      if (childOptions.toolChoice !== undefined) body.tool_choice = childOptions.toolChoice;
      else if (childOptions.tool_choice !== undefined) body.tool_choice = childOptions.tool_choice;
    }

    let resp;
    try {
      resp = await fetchImpl(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
        signal: childOptions && childOptions.signal,
      });
    } catch (e) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK_ERROR', message: String(e && e.message || e) } } };
      return;
    }
    if (!resp.ok) {
      let text = '';
      try { text = await resp.text(); } catch { /* 忽略 */ }
      yield { type: 'finish', reason: { kind: 'error', failure: mapHttpError(resp.status, text) } };
      return;
    }
    if (!resp.body || typeof resp.body.getReader !== 'function') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_STREAM', message: 'NIM 未返回 SSE 流' } } };
      return;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finishKind = 'stop';
    let finishFailure = null;
    let usage = null;
    const toolIndexById = new Map();
    let toolCounter = 0;
    const getToolIndex = (id) => {
      if (id && toolIndexById.has(id)) return toolIndexById.get(id);
      const idx = toolCounter++;
      if (id) toolIndexById.set(id, idx);
      return idx;
    };

    // 一个 SSE 帧可能同时携带 content / reasoning / tool_calls / finish_reason，
    // 所以必须把所有产物都收集起来（绝不能遇到第一个就 return，否则同帧的 finish_reason 会丢）。
    const handlePayload = (payload) => {
      if (!payload || payload === '[DONE]') return [];
      let data;
      try { data = JSON.parse(payload); } catch { return []; }
      if (data.usage) usage = {
        inputTokens: data.usage.prompt_tokens || 0,
        outputTokens: data.usage.completion_tokens || 0,
        totalTokens: data.usage.total_tokens || 0,
        cachedTokens: (data.usage.prompt_tokens_details && data.usage.prompt_tokens_details.cached_tokens) || 0,
        reasoningTokens: (data.usage.completion_tokens_details && data.usage.completion_tokens_details.reasoning_tokens) || 0,
      };
      const out = [];
      const choices = Array.isArray(data.choices) ? data.choices : [];
      for (const ch of choices) {
        const delta = ch && ch.delta;
        if (delta && typeof delta.content === 'string' && delta.content) {
          out.push({ type: 'text-delta', index: ch.index || 0, text: delta.content });
        }
        if (delta && typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          out.push({ type: 'reasoning-delta', index: ch.index || 0, text: delta.reasoning_content });
        }
        if (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
          out.push({ __toolCalls: delta.tool_calls });
        }
        if (ch.finish_reason) {
          if (ch.finish_reason === 'length') finishKind = 'max-tokens';
          else if (ch.finish_reason === 'content_filter' || ch.finish_reason === 'error') {
            finishKind = 'error';
            finishFailure = { code: 'CONTENT_FILTER', message: 'NVIDIA 内容安全拦截（' + ch.finish_reason + '）' };
          } else finishKind = 'stop';
        }
      }
      return out;
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') { buffer = ''; break; }
          const results = handlePayload(payload);
          for (const result of results) {
            if (result.__toolCalls) {
              for (const tc of result.__toolCalls) {
                const idx = getToolIndex(tc.id);
                const fn = tc.function || {};
                yield {
                  type: 'tool-call-delta', index: idx,
                  id: tc.id || undefined,
                  name: fn.name || undefined,
                  argumentsDelta: typeof fn.arguments === 'string' ? fn.arguments : '',
                };
              }
            } else {
              yield result;
            }
          }
        }
      }
    } catch (e) {
      // 上游中断：若还没拿到 stop，按网络错误交给引擎（已吐正文会走降级收尾）。
      if (finishKind === 'stop') {
        finishKind = 'error';
        finishFailure = { code: 'NETWORK_ERROR', message: String(e && e.message || e) };
      }
    } finally {
      try { reader.releaseLock(); } catch { /* 忽略 */ }
    }

    if (usage) yield { type: 'usage', usage };
    if (finishKind === 'error') {
      yield { type: 'finish', reason: { kind: 'error', failure: finishFailure || { code: 'UPSTREAM_ERROR', message: 'NVIDIA 流错误' } } };
    } else {
      yield { type: 'finish', reason: { kind: finishKind } };
    }
  };
}
