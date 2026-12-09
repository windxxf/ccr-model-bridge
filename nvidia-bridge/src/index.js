/**
 * dsh-nvidia-bridge —— 把 DSH 的「NVIDIA 模型组（自动）」故障转移引擎暴露成 OpenAI 兼容 HTTP 服务。
 * 供本地 Claude Code / CCR 调用：自动切换到下一个可用模型 + 写一半自动续写。
 *
 * 直接复用插件的纯引擎 src/engine/group.js（自动切换、熔断、续写、溢出处理全在里面），
 * 只在外面接 NIM 客户端与 OpenAI 协议。无 DSH 进程依赖。
 */
import http from 'node:http';
import { createNimStreamChild, loadNvidiaKey } from './nim-client.js';
import {
  createHealthRegistry,
  runFailover,
  isAutoMemberId,
} from './engine/group.js';

const PORT = Number.isFinite(Number(process.env.BRIDGE_PORT)) ? Number(process.env.BRIDGE_PORT) : 3460;
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';

/** 组内成员（与插件 AUTO_SEED_MODELS 对齐）。contextWindow 用于溢出时优先换大窗口成员。 */
function inferContextWindow(id) {
  if (/deepseek-v4|nemotron-3-ultra|nemotron-3\.5-(super|ultra)|llama-3\.1|mistral-large/i.test(id)) return 1048576;
  if (/nemotron|llama|mistral|qwen|glm|kimi|step|minimax|gpt-oss|muse/i.test(id)) return 262144;
  return 1048576;
}
const MEMBERS = [
  { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', name: 'Nemotron 3.5 Lightning', contextWindow: inferContextWindow('nemotron-3.5-lightning'), maxTokens: 32768 },
  { id: 'nvidia/nemotron-3.5-bolt-e4b', name: 'Nemotron 3.5 Bolt', contextWindow: inferContextWindow('nemotron-3.5-bolt'), maxTokens: 32768 },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b', name: 'Nemotron 3 Ultra', contextWindow: inferContextWindow('nemotron-3-ultra'), maxTokens: 32768 },
  { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', name: 'Nemotron 3 Nano Omni (reasoning)', contextWindow: inferContextWindow('nemotron-3-nano-omni'), maxTokens: 32768 },
];

const MAX_TOKENS = Number(process.env.BRIDGE_MAX_TOKENS || 32768);
const MAX_CONTINUATIONS = Number(process.env.BRIDGE_MAX_CONTINUATIONS || 2);
const FIRST_BYTE_TIMEOUT = Number(process.env.BRIDGE_FIRST_BYTE_TIMEOUT || 30000);
const FIRST_TEXT_TIMEOUT = Number(process.env.BRIDGE_FIRST_TEXT_TIMEOUT || 60000);

const health = createHealthRegistry();
const streamChild = createNimStreamChild();
const activity = []; // 最近的尝试/切换日志，供 /health 查看

function log(event) {
  const row = { at: new Date().toISOString(), ...event };
  activity.push(row);
  if (activity.length > 200) activity.shift();
  const tag = event.kind === 'failover' ? '🔀' : event.kind === 'continuation' ? '✍️' : event.kind === 'error' ? '❌' : '✅';
  console.error(tag, JSON.stringify(row));
}

/** 运行一次引擎，返回 DSH 流块的 async generator。 */
function runGroup(body, signal) {
  const requestedModel = String(body && body.model || '__auto__');
  const model = isAutoMemberId(requestedModel) || /auto/i.test(requestedModel) ? '__auto__' : requestedModel;
  const options = {
    model,
    messages: (body && body.messages) || [],
    maxTokens: Number.isFinite(body && body.max_tokens) ? body.max_tokens : MAX_TOKENS,
    // 转发工具定义，否则模型不知道自己有工具，会输出 <read>...</read> 这类伪工具 XML 文本。
    ...(Array.isArray(body && body.tools) && body.tools.length ? { tools: body.tools } : {}),
    ...(body && body.tool_choice !== undefined ? { toolChoice: body.tool_choice } : {}),
    signal,
    sessionId: 'bridge',
  };
  return runFailover(options, {
    streamChild,
    health,
    candidates: MEMBERS,
    childProvider: 'nvidia',
    firstByteTimeoutMs: FIRST_BYTE_TIMEOUT,
    firstTextTimeoutMs: FIRST_TEXT_TIMEOUT,
    maxTokens: () => MAX_TOKENS,
    maxContinuations: () => MAX_CONTINUATIONS,
    onAttempt(info) {
      if (info.continuations > 0) log({ kind: 'continuation', member: info.member && info.member.id, count: info.continuations, emitted: info.emitted });
      if (info.failover) log({ kind: 'failover', from: info.failoverFrom, to: info.member && info.member.id, error: info.error && info.error.code });
      if (!info.error && !info.failover && !(info.continuations > 0)) log({ kind: 'attempt', member: info.member && info.member.id, firstByteMs: info.firstByteMs });
      if (info.error && info.fatal) log({ kind: 'error', fatal: true, error: info.error });
    },
    onFailover(info) {
      if (info.exhausted) log({ kind: 'error', exhausted: true, error: info.error });
    },
  });
}

/** 把 DSH 流块累积成 OpenAI 非流式响应结构。 */
function collectCompletion(chunks, model) {
  let content = '';
  let reasoning = '';
  let finishKind = 'stop';
  let failure = null;
  let usage = null;
  const toolCalls = [];
  for (const chunk of chunks) {
    if (!chunk) continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') content += chunk.text;
    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text;
    else if (chunk.type === 'usage') usage = chunk.usage;
    else if (chunk.type === 'tool-call-delta') {
      const idx = Number.isFinite(chunk.index) ? chunk.index : 0;
      if (!toolCalls[idx]) toolCalls[idx] = { id: chunk.id || ('call_' + idx), type: 'function', function: { name: chunk.name || '', arguments: '' } };
      if (chunk.name) toolCalls[idx].function.name = chunk.name;
      if (chunk.argumentsDelta) toolCalls[idx].function.arguments += chunk.argumentsDelta;
    } else if (chunk.type === 'finish' && chunk.reason) {
      finishKind = chunk.reason.kind;
      if (chunk.reason.failure) failure = chunk.reason.failure;
    }
  }
  const cleanTools = toolCalls.filter(Boolean);
  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (cleanTools.length) message.tool_calls = cleanTools;
  // 引擎在吐出工具调用后仍以 kind:'stop' 收尾；OpenAI/CCR 靠 finish_reason=tool_calls 判断要执行工具。
  const finishReason = cleanTools.length ? 'tool_calls'
    : finishKind === 'max-tokens' ? 'length'
    : finishKind === 'tool-calls' ? 'tool_calls'
    : finishKind === 'error' || finishKind === 'aborted' ? 'stop' : 'stop';
  return {
    id: 'chatcmpl-bridge-' + Date.now().toString(36),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: usage ? {
      prompt_tokens: usage.inputTokens || 0,
      completion_tokens: usage.outputTokens || 0,
      total_tokens: usage.totalTokens || 0,
    } : undefined,
    // 若失败但已无正文（真错误），用 error 字段透出，CCR/Claude 能显示原因。
    ...(failure && !content ? { error: { code: failure.code, message: failure.message } } : {}),
  };
}

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function parseAuth(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

async function handleChatCompletions(req, res, bodyText) {
  let body;
  try { body = JSON.parse(bodyText || '{}'); } catch { return sendJson(res, 400, { error: { message: 'invalid JSON' } }); }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return sendJson(res, 400, { error: { message: 'messages is required' } });
  }
  const controller = new AbortController();
  req.on('close', () => { try { controller.abort(); } catch { /* 忽略 */ } });

  const chunks = [];
  try {
    for await (const chunk of runGroup(body, controller.signal)) chunks.push(chunk);
  } catch (e) {
    return sendJson(res, 500, { error: { message: String(e && e.message || e) } });
  }
  const result = collectCompletion(chunks, body.model || '__auto__');
  if (result.error) {
    // 让 HTTP 层也返回成功体（OpenAI 惯例把错误放 body），Claude 侧能读到 message。
    console.error('ℹ️ 组调用返回错误（无正文）：', JSON.stringify(result.error));
  }
  return sendJson(res, 200, result);
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const path = url.pathname;
  // 可选鉴权：设置 BRIDGE_API_KEY 后，请求需带对应 Bearer。
  const expectedKey = process.env.BRIDGE_API_KEY || '';
  if (expectedKey && path !== '/health' && parseAuth(req) !== expectedKey) {
    return sendJson(res, 401, { error: { message: 'invalid api key' } });
  }

  if (req.method === 'GET' && path === '/health') {
    return sendJson(res, 200, {
      ok: true,
      keyConfigured: Boolean(loadNvidiaKey()),
      config: { maxTokens: MAX_TOKENS, maxContinuations: MAX_CONTINUATIONS, members: MEMBERS.map(m => m.id) },
      health: health.snapshot(MEMBERS.map(m => m.id)),
      recentActivity: activity.slice(-20),
    });
  }
  if (req.method === 'GET' && path === '/v1/models') {
    return sendJson(res, 200, {
      object: 'list',
      data: [
        { id: '__auto__', object: 'model', owned_by: 'nvidia-group', name: 'NVIDIA 模型组（自动）' },
        ...MEMBERS.map(m => ({ id: m.id, object: 'model', owned_by: 'nvidia', name: m.name })),
      ],
    });
  }
  if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
    const bodyText = await readBody(req);
    return handleChatCompletions(req, res, bodyText);
  }
  return sendJson(res, 404, { error: { message: 'not found' } });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(e => {
    console.error('handler error:', e);
    if (!res.headersSent) sendJson(res, 500, { error: { message: String(e && e.message || e) } });
  });
});

server.listen(PORT, HOST, () => {
  console.error(`dsh-nvidia-bridge listening on http://${HOST}:${PORT}`);
  console.error(`  key configured: ${Boolean(loadNvidiaKey())}`);
  console.error(`  members: ${MEMBERS.map(m => m.id).join(', ')}`);
  console.error(`  maxTokens=${MAX_TOKENS} maxContinuations=${MAX_CONTINUATIONS}`);
});

export { server, runGroup, MEMBERS, collectCompletion };
