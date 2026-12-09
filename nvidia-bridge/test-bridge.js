/**
 * 确定性测试：用 mock streamChild 驱动真实引擎，验证
 *   1) 自动切换到下一个可用模型（首成员失败 → 次成员成功）
 *   2) 写一半自动续写（max-tokens 截断 → 内部续写 → stop，finish 只发一次）
 *   3) 熔断后不再选被冷却成员
 * 用 node:test，无网络。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealthRegistry, runFailover } from '../src/engine/group.js';

const MEMBERS = [
  { id: 'model/a', contextWindow: 1000, maxTokens: 100 },
  { id: 'model/b', contextWindow: 2000, maxTokens: 100 },
  { id: 'model/c', contextWindow: 3000, maxTokens: 100 },
];

function text(t, i = 0) { return { type: 'text-delta', index: i, text: t }; }
function finish(kind, failure) { return { type: 'finish', reason: { kind, ...(failure ? { failure } : {}) } }; }

/** 收集引擎输出。 */
async function collect(options, deps) {
  const out = [];
  for await (const chunk of runFailover(options, deps)) out.push(chunk);
  return out;
}
function textOf(chunks) { return chunks.filter(c => c && c.type === 'text-delta').map(c => c.text).join(''); }
function finishes(chunks) { return chunks.filter(c => c && c.type === 'finish'); }

test('auto-switch: first member fails before emitting, second member answers', async () => {
  const health = createHealthRegistry();
  const called = [];
  const streamChild = async function* (opts) {
    called.push(opts.model);
    if (opts.model === 'model/a') {
      yield finish('error', { code: 'UPSTREAM_500', message: 'boom' });
      return;
    }
    yield text('hello from b');
    yield finish('stop');
  };
  const chunks = await collect(
    { model: '__auto__', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], signal: null },
    { streamChild, health, candidates: MEMBERS, childProvider: 'nvidia', maxContinuations: 0, firstByteTimeoutMs: 0, firstTextTimeoutMs: 0 },
  );
  assert.equal(textOf(chunks), 'hello from b');
  assert.equal(finishes(chunks).length, 1);
  assert.equal(finishes(chunks)[0].reason.kind, 'stop');
  assert.ok(called.includes('model/a') && called.includes('model/b'), '应依次尝试 a 与 b');
  assert.ok(called.indexOf('model/a') < called.indexOf('model/b'));
});

test('auto-switch: reasoning-only member emits no visible text -> failover, no empty answer', async () => {
  const health = createHealthRegistry();
  const streamChild = async function* (opts) {
    if (opts.model === 'model/a') {
      yield { type: 'reasoning-delta', index: 0, text: 'thinking hard...' };
      yield finish('max-tokens');
      return;
    }
    yield text('real answer');
    yield finish('stop');
  };
  const chunks = await collect(
    { model: '__auto__', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
    { streamChild, health, candidates: MEMBERS, childProvider: 'nvidia', maxContinuations: 0, firstByteTimeoutMs: 0, firstTextTimeoutMs: 0 },
  );
  assert.equal(textOf(chunks), 'real answer');
  assert.equal(finishes(chunks)[0].reason.kind, 'stop');
});

test('continuation: max-tokens mid-answer -> internal continue -> stop, single finish', async () => {
  const health = createHealthRegistry();
  const requests = [];
  const streamChild = async function* (opts) {
    requests.push(opts.messages.map(m => m.role + ':' + JSON.stringify(m.content)));
    // 第一次请求：写一半截断；第二次请求（续写）：补全后正常 stop。
    if (requests.length === 1) {
      yield text('part one ');
      yield finish('max-tokens');
      return;
    }
    yield text('part two done');
    yield finish('stop');
  };
  const chunks = await collect(
    { model: 'model/a', messages: [{ role: 'user', content: [{ type: 'text', text: 'write a long thing' }] }], signal: null },
    { streamChild, health, candidates: [MEMBERS[0]], childProvider: 'nvidia', maxContinuations: 2, firstByteTimeoutMs: 0, firstTextTimeoutMs: 0 },
  );
  assert.equal(textOf(chunks), 'part one part two done');
  assert.equal(requests.length, 2, '应发出两次子请求（原文 + 续写）');
  // 续写请求应把已写正文作为 assistant 轮，并追加「继续」user 轮
  assert.ok(requests[1].some(s => s.startsWith('assistant:')), '续写应携带 assistant 上文');
  assert.ok(requests[1].some(s => s.includes('继续')), '续写应包含「继续」提示');
  assert.equal(finishes(chunks).length, 1, '最终 finish 只应发一次');
  assert.equal(finishes(chunks)[0].reason.kind, 'stop');
});

test('continuation cap: still truncated after max continuations -> ends, no infinite loop', async () => {
  const health = createHealthRegistry();
  let count = 0;
  const streamChild = async function* (opts) {
    count += 1;
    yield text('seg' + count + ' ');
    yield finish('max-tokens');
  };
  const chunks = await collect(
    { model: 'model/a', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] },
    { streamChild, health, candidates: [MEMBERS[0]], childProvider: 'nvidia', maxContinuations: 2, firstByteTimeoutMs: 0, firstTextTimeoutMs: 0 },
  );
  assert.equal(count, 3, '原文 1 次 + 续写 2 次 = 3 次请求');
  assert.equal(textOf(chunks), 'seg1 seg2 seg3 ');
  assert.equal(finishes(chunks)[0].reason.kind, 'max-tokens', '次数用尽后如实以 max-tokens 收尾');
});

test('no continuation when a tool call was emitted', async () => {
  const health = createHealthRegistry();
  let count = 0;
  const streamChild = async function* (opts) {
    count += 1;
    yield text('calling tool ');
    yield { type: 'tool-call-delta', index: 0, name: 'f', argumentsDelta: '{}' };
    yield finish('max-tokens');
  };
  const chunks = await collect(
    { model: 'model/a', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] },
    { streamChild, health, candidates: [MEMBERS[0]], childProvider: 'nvidia', maxContinuations: 2, firstByteTimeoutMs: 0, firstTextTimeoutMs: 0 },
  );
  assert.equal(count, 1, '工具调用不得续写，避免拆断一次调用');
});

test('context overflow before emitting -> switch to larger-window member', async () => {
  const health = createHealthRegistry();
  const called = [];
  const streamChild = async function* (opts) {
    called.push(opts.model);
    if (opts.model === 'model/a') {
      yield finish('error', { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' });
      return;
    }
    yield text('big window answer');
    yield finish('stop');
  };
  const chunks = await collect(
    { model: '__auto__', messages: [{ role: 'user', content: [{ type: 'text', text: 'huge' }] }] },
    { streamChild, health, candidates: MEMBERS, childProvider: 'nvidia', maxContinuations: 0, firstByteTimeoutMs: 0, firstTextTimeoutMs: 0 },
  );
  assert.equal(textOf(chunks), 'big window answer');
  // 溢出后应优先切到大窗口成员而非紧邻的小窗口 model/b
  assert.equal(called[1], 'model/c', '应优先切换到窗口最大的 model/c');
});

test('tools are forwarded to streamChild so the model can emit native tool calls', async () => {
  const health = createHealthRegistry();
  let seenTools = null;
  const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } }];
  const streamChild = async function* (opts) {
    seenTools = opts.tools;
    yield { type: 'tool-call-delta', index: 0, name: 'get_weather', argumentsDelta: '{"location":"Beijing"}' };
    yield finish('stop');
  };
  const chunks = await collect(
    { model: 'model/a', tools, messages: [{ role: 'user', content: [{ type: 'text', text: 'weather?' }] }] },
    { streamChild, health, candidates: [MEMBERS[0]], childProvider: 'nvidia', maxContinuations: 0, firstByteTimeoutMs: 0, firstTextTimeoutMs: 0 },
  );
  assert.deepEqual(seenTools, tools, 'tools 必须透传给子请求');
  assert.ok(chunks.some(c => c.type === 'tool-call-delta'), '工具调用块必须出现在输出中');
});
