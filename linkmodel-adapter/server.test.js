import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach, mock, test } from 'node:test';
import timers from 'node:timers/promises';
import express from 'express';

const client = globalThis.fetch;
const upstream = 'https://mock.invalid/v1/images/generations';
const asset = 'https://asset.invalid/1.png?sig=fake%2Bvalue';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const start = Date.UTC(2026, 0, 1);
let server, origin, now, waits, calls, replies;

/** 返回任务状态的模拟 JSON 响应，成功时包含原样签名地址。 */
function task(status = 'Success') {
  return Response.json({ code: 0, data: { status, output_images: [asset] } });
}

/** 按请求类型记录参数并消费预设故障；没有网络回退路径。 */
async function fakeFetch(url, options) {
  const kind = options.method === 'POST' ? 'create' : url === asset ? 'download' : 'poll';
  const list = calls[kind];
  list.push({ url, ...options, body: options.body && JSON.parse(options.body) });
  if (replies[kind]) return replies[kind](list.length, options);
  if (kind === 'create') return Response.json({ code: 0, data: { task_id: `id-${list.length}` } });
  if (kind === 'poll') return task();
  return new Response(png, { headers: { 'Content-Type': 'image/png' } });
}

/** 导入真实服务前仅替换外部边界：本机随机端口、假上游、假时钟及假配置。 */
before(async () => {
  Object.assign(process.env, {
    LINKMODEL_BASE_URL: 'https://mock.invalid/v1', LINKMODEL_MODEL: 'seedream-5.0-pro',
    LINKMODEL_API_KEY: 'fake-fallback', POLL_TIMEOUT_MS: '200000', PORT: '0',
  });
  mock.method(globalThis, 'fetch', fakeFetch);
  mock.method(Date, 'now', () => now);
  mock.method(timers, 'setTimeout', async (ms, value, { signal }) => {
    signal.throwIfAborted();
    waits.push(ms);
    now += ms;
  });
  const listen = express.application.listen;
  mock.method(express.application, 'listen', function () {
    server = listen.call(this, 0, '127.0.0.1');
    return server;
  });
  await import('./server.js');
  if (!server.listening) await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

/** 每个场景独立记录请求、虚拟时间与模拟响应。 */
beforeEach(() => {
  now = start;
  waits = [];
  calls = { create: [], poll: [], download: [] };
  replies = {};
});

/** 关闭回环服务并恢复进程内替身。 */
after(() => {
  server?.close();
  mock.restoreAll();
});

/** 通过本地 HTTP 提交 JSON 或 multipart，返回状态和实际响应体。 */
async function send(fields = {}, edit = false, key = 'fake-key', signal) {
  const multipart = fields instanceof FormData;
  const response = await client(`${origin}/v1/images/${edit ? 'edits' : 'generations'}`, {
    method: 'POST', redirect: 'error', signal,
    headers: {
      ...(!multipart && { 'Content-Type': 'application/json' }),
      ...(key && { Authorization: `Bearer ${key}` }),
    },
    body: multipart ? fields : JSON.stringify({ prompt: 'test', ...fields }),
  });
  return { status: response.status, body: await response.json() };
}

/** 构造带提示词的编辑表单；文件字段名和文件内容由测试指定。 */
function form(...files) {
  const data = new FormData();
  data.append('prompt', 'test');
  for (const [field, bytes] of files) data.append(field, new Blob([bytes], { type: 'image/png' }), 'ref.png');
  return data;
}

/** 返回实际 HTTP 状态和三类上游请求计数，便于直接比对旧基线。 */
function counts(result) {
  return [result.status, calls.create.length, calls.poll.length, calls.download.length];
}

for (const [name, fields, edit = false, status = 400] of [
  ['empty-edits', form(), true], ['size=4K', { size: '4K' }], ['n=3abc', { n: '3abc' }],
  ['未知文件字段', form(['other', png]), true], ['空文件', form(['image', '']), true],
  ['空引用', { image: 'data:image/png;base64,  ' }, true], ['空对象引用', { image: {} }, true],
  ['参考图与空文件混传', form(['image', png], ['image', '']), true],
  ['超过文件数量', form(...Array(11).fill(['image[]', png])), true],
  ['JSON 超过十图', { images: Array(11).fill('YQ==') }, true],
  ['透明无图', { background: 'transparent' }],
  ['透明 JPEG', { background: 'transparent', image: 'YQ==', output_format: 'jpeg' }],
  ['quality=4K', { quality: '4K', size: '1024x1024' }], ['未知比例', { aspect_ratio: '7:11' }],
  ['quality 数组', { quality: ['auto', '4K'] }], ['quality 对象', { quality: { tier: '4K' } }],
  ['非自身比例', { size: 'auto', aspect_ratio: 'constructor' }], ['超长边', { size: '2049x1', quality: '1K' }],
  ...['0x1', '-1x123', '1024x1024px', '', ['1024x1024'], null].map(size => [`非法尺寸 ${JSON.stringify(size)}`, { size }]),
  ...[0, -1, 1.5, 5, '1.0', '', [1], null].map(n => [`非法 n ${JSON.stringify(n)}`, { n }]),
]) {
  // 所有不合规输入必须在首次创建之前拒绝。
  test(name, async () => assert.deepEqual(counts(await send(fields, edit)), [status, 0, 0, 0]));
}

// 同名表单参数经 Multer 解析为数组，不得因字符串拼接而降级为默认档。
test('multipart 重复 quality', async () => {
  const fields = form(['image', png]);
  fields.append('quality', '4K');
  fields.append('quality', 'auto');
  assert.deepEqual(counts(await send(fields, true)), [400, 0, 0, 0]);
});

// 临时清空测试后备值，核对未认证时的完整安全响应。
test('缺少密钥且无后备', async () => {
  const fallback = process.env.LINKMODEL_API_KEY;
  try {
    process.env.LINKMODEL_API_KEY = '';
    const result = await send({}, false, '');
    assert.deepEqual(counts(result), [401, 0, 0, 0]);
    assert.deepEqual(result.body.error, {
      type: 'authentication_error', code: 401,
      message: 'Missing LinkModel API key (Authorization: Bearer ...)',
    });
  } finally {
    process.env.LINKMODEL_API_KEY = fallback;
  }
});

for (const value of ['15m', '900_000', '10000', '9999', '10000.5', '9007199254740992']) {
  // 用唯一模块地址模拟独立启动；拦截任何监听尝试，确保错误配置不开放服务。
  test(`无效 POLL_TIMEOUT_MS=${value} 启动即拒绝`, async t => {
    const original = process.env.POLL_TIMEOUT_MS;
    const listen = t.mock.method(express.application, 'listen', () => { throw Error('unexpected listen'); });
    try {
      process.env.POLL_TIMEOUT_MS = value;
      await assert.rejects(import(`./server.js?invalid=${value}`), /POLL_TIMEOUT_MS/);
      assert.equal(listen.mock.callCount(), 0);
      assert.deepEqual([calls.create.length, calls.poll.length, calls.download.length], [0, 0, 0]);
    } finally {
      process.env.POLL_TIMEOUT_MS = original;
    }
  });
}

// 健康和模型发现只返回本地信息，不发起任何上游访问。
test('健康检查和模型发现', async () => {
  const health = await client(`${origin}/healthz`, { redirect: 'error' });
  const models = await client(`${origin}/v1/models`, { redirect: 'error' });
  assert.deepEqual(await health.json(), { ok: true, model: 'seedream-5.0-pro' });
  assert.equal((await models.json()).data[0].id, 'seedream-5.0-pro');
  assert.deepEqual(counts(models), [200, 0, 0, 0]);
});

// 大文件单独构造，避免其他测试持有大缓冲区。
test('文件超过 20 MiB', async () => {
  const data = form(['image', Buffer.alloc(20 * 1024 * 1024 + 1)]);
  assert.deepEqual(counts(await send(data, true)), [413, 0, 0, 0]);
});

// 覆盖请求头、默认值、输出结构和签名地址，禁止下载携带模型凭据。
test('文生图 stream 仍响应普通 JSON', async () => {
  const result = await send({ stream: true, output_format: 'webp' });
  assert.deepEqual(counts(result), [200, 1, 1, 1]);
  assert.equal(result.body.data[0].b64_json, png.toString('base64'));
  assert.deepEqual(calls.create[0].body, {
    prompt: 'test', model: 'seedream-5.0-pro', size: '2048x2048', quality: '2K',
    output_format: 'png', max_images: 1, watermark: false,
  });
  assert.equal(calls.create[0].url, upstream);
  assert.equal(calls.create[0].redirect, 'error');
  assert.equal(calls.create[0].headers.Authorization, 'Bearer fake-key');
  assert.equal(calls.poll[0].url, `${upstream}/id-1`);
  assert.equal(calls.download[0].url, asset);
  assert.equal(new Headers(calls.download[0].headers).has('authorization'), false);
});

// 多种合法表单字段混用时，文件顺序不变。
test('多参考图 multipart 与后备密钥', async () => {
  const data = form(['image', png], ['image[]', 'a'], ['image[]', 'b'], ['images', 'c']);
  assert.deepEqual(counts(await send(data, true, '')), [200, 1, 1, 1]);
  assert.equal(calls.create[0].headers.Authorization, 'Bearer fake-fallback');
  assert.deepEqual(calls.create[0].body.images, [png.toString('base64'), 'YQ==', 'Yg==', 'Yw==']);
});

// 兼容 JSON 中的 URL、原始 Base64 以及数据 URL。
test('JSON 引用及透明单图', async () => {
  const images = [{ image_url: asset }, { b64_json: 'YQ==' }, 'data:image/png;base64,Yg=='];
  assert.equal((await send({ images }, true)).status, 200);
  assert.deepEqual(calls.create[0].body.images, [asset, 'YQ==', 'Yg==']);
  assert.equal((await send({ image: { url: asset }, background: 'transparent' }, true)).status, 200);
  assert.equal(calls.create[1].body.background, 'transparent');
});

for (const [size, ratio, quality, tier, pixels = size] of [
  ['1824x1024', '16:9', 'auto', '1K'], ['1024x1824', '9:16', 'low', '1K'],
  ['1536x1024', '3:2', 'high', '1K'], ['2048x1360', '3:2', 'medium', '2K'],
  ['2048x1152', '16:9', 'auto', '2K'], ['1152x2048', '9:16', 'auto', '2K'],
  ['2048x1024', '2:1', 'auto', '2K'], ['1824x1024', undefined, 'auto', '2K'],
  ['1700x1000', '16:9', 'auto', '2K'], ['1824x1024', '16:9', '2K', '2K'],
  ['2048x1152', '16:9', '1K', '1K'], ['auto', '16:9', 'auto', '2K', '2048x1152'],
  [undefined, 'auto', 'auto', '2K', '2048x2048'],
]) {
  // 仅通过真实出站负载验证档位，不把价格当作预期。
  test(`尺寸 ${size} 比例 ${ratio} 质量 ${quality} → ${pixels} ${tier}`, async () => {
    assert.deepEqual(counts(await send({ size, aspect_ratio: ratio, quality })), [200, 1, 1, 1]);
    const payload = calls.create[0].body;
    assert.deepEqual([payload.size, payload.quality], [pixels, tier]);
  });
}

/** 构造响应头已到达、正文读取时断流的响应。 */
function brokenBody() {
  return new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('broken fake-secret')); },
  }), { headers: { 'Content-Type': 'image/png' } });
}

for (const [name, reply, status] of [
  ['超时', () => { throw new DOMException('slow', 'TimeoutError'); }, 504],
  ['网关超时', () => new Response('', { status: 504 }), 504],
  ['断网', () => { throw new TypeError('fake-secret'); }, 502], ['正文断流', brokenBody, 502],
  ['HTML 200', () => new Response('<html>fake-secret</html>'), 502],
  ['重定向', () => Response.redirect(asset, 307), 502],
  ['缺少任务编号', () => Response.json({ code: 0 }), 502],
  ['业务拒绝', () => Response.json({ code: 400, msg: 'invalid' }), 400],
  ['鉴权失败', () => new Response('fake-secret', { status: 401 }), 401],
  ['限流', () => new Response('fake-secret', { status: 429 }), 429],
]) {
  // 创建结果不确定时也不能再发 POST，错误消息不得透出正文或签名。
  test(`创建${name}不重放`, async () => {
    replies.create = reply;
    const result = await send();
    assert.deepEqual(counts(result), [status, 1, 0, 0]);
    assert.equal(calls.create[0].redirect, 'error');
    assert.doesNotMatch(JSON.stringify(result.body), /fake-secret|sig=/);
  });
}

// 用虚拟时钟验证节奏和服务端指定的最短等待，不让 CI 真实睡眠。
test('轮询 HTML 503 再成功', async () => {
  replies.poll = n => n === 1 ? new Response('<html>', { status: 503 }) : task();
  assert.deepEqual(counts(await send()), [200, 1, 2, 1]);
  assert.deepEqual(waits, [10000, 3000]);
});

test('轮询断流、网络错误、408、429 与两种 Retry-After', async () => {
  replies.poll = n => {
    if (n === 1) return brokenBody();
    if (n === 2) throw new TypeError('reset');
    if (n === 3) return new Response('', { status: 408, headers: { 'Retry-After': '8' } });
    if (n === 4) return new Response('', { status: 429, headers: { 'Retry-After': new Date(now + 9000).toUTCString() } });
    return task();
  };
  assert.deepEqual(counts(await send()), [200, 1, 5, 1]);
  assert.deepEqual(waits, [10000, 3000, 3000, 8000, 9000]);
});

test('持续等待按三段间隔截止', async () => {
  replies.poll = n => n === 1 ? task('Pending') : task('Processing');
  assert.equal((await send()).status, 504);
  assert.equal(calls.create.length, 1);
  assert.deepEqual([...new Set(waits.slice(0, -1))], [10000, 3000, 6000]);
  assert.equal(waits.at(-2), 10000);
  assert.equal(now - start, 200000);
});

test('轮询 Retry-After 超过预算', async () => {
  replies.poll = () => new Response('', { status: 503, headers: { 'Retry-After': '1000' } });
  assert.deepEqual(counts(await send()), [504, 1, 1, 0]);
  assert.ok(now - start <= 200000);
});

for (const [name, reply, status] of [
  ['失败', () => task('Failed'), 400], ['取消', () => task('Cancelled'), 400],
  ['未知状态', () => task('Other'), 502], ['非 JSON', () => new Response('<html>'), 502],
  ['业务错误', () => Response.json({ code: 400 }), 502],
]) {
  // 终态及协议错误属于明确结果，不触发暂态重试。
  test(`轮询${name}不重试`, async () => {
    replies.poll = reply;
    assert.deepEqual(counts(await send()), [status, 1, 1, 0]);
  });
}

for (const [name, first] of [
  ['瞬断', () => { throw new TypeError('reset'); }], ['正文断流', brokenBody],
  ['超时', () => { throw new DOMException('slow', 'TimeoutError'); }],
  ['空图片', () => new Response(null, { headers: { 'Content-Type': 'image/png' } })],
  ['503', () => new Response('', { status: 503, headers: { 'Retry-After': '5' } })],
]) {
  // 下载失败仅重试原地址，不重复创建或轮询。
  test(`下载${name}后成功`, async () => {
    replies.download = n => n === 1 ? first() : new Response(png, { headers: { 'Content-Type': 'image/png' } });
    assert.deepEqual(counts(await send()), [200, 1, 1, 2]);
    assert.ok(calls.download.every(call => call.url === asset && !new Headers(call.headers).has('authorization')));
    if (name === '503') assert.ok(waits.at(-1) >= 5000);
  });
}

test('下载持续 503 最多三次', async () => {
  replies.download = () => new Response('', { status: 503 });
  assert.deepEqual(counts(await send()), [502, 1, 1, 3]);
});

// 空正文不应作为有效图片返回，也不得重新创建任务。
test('下载持续空图片三次后失败', async () => {
  replies.download = () => new Response(null, { headers: { 'Content-Type': 'image/png' } });
  const result = await send();
  assert.deepEqual(counts(result), [502, 1, 1, 3]);
  assert.equal(result.body.data, undefined);
});

// 按生产代码指定的超时创建可控信号，分块传输时推进虚拟时钟，检查实际传入的组合信号。
test('稳定下载 45 秒不应被提前中断', async t => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    deadlines.push({ at: now + ms, controller });
    return controller.signal;
  });
  replies.download = (n, { signal }) => new Response(new ReadableStream({
    // 每 15 秒传输一段，触发所有已经到期的信号，模拟接收正文期间的超时。
    start(stream) {
      for (let i = 0; i < 3; i++) {
        now += 15_000;
        for (const { at, controller } of deadlines) {
          if (now >= at) controller.abort(new DOMException('slow', 'TimeoutError'));
        }
        signal.throwIfAborted();
        stream.enqueue(png.subarray(i * 20, i === 2 ? png.length : (i + 1) * 20));
      }
      stream.close();
    },
  }), { headers: { 'Content-Type': 'image/png' } });
  const result = await send();
  assert.deepEqual(counts(result), [200, 1, 1, 1]);
  assert.equal(result.body.data[0].b64_json, png.toString('base64'));
  assert.equal(now - start, 10_000 + 45_000);
});

// 在两阶段分别只剩 1 秒时检查第二次 GET 的实际超时参数。
test('单次轮询和下载超时不超过各自剩余预算', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  replies.poll = n => n === 1 ? new Response('', { status: 503, headers: { 'Retry-After': '189' } }) : task();
  replies.download = () => new Response('', { status: 429, headers: { 'Retry-After': '119' } });
  assert.deepEqual(counts(await send()), [504, 1, 2, 2]);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [120000, 60000, 1000, 120000, 1000]);
  assert.equal(now - start, 199000 + 120000);
});

test('下载签名失效不刷新', async () => {
  replies.download = () => new Response('', { status: 403 });
  assert.deepEqual(counts(await send()), [502, 1, 1, 1]);
});

test('n=3 串行三次', async () => {
  const result = await send({ n: '3' });
  assert.deepEqual(counts(result), [200, 3, 3, 3]);
  assert.equal(result.body.data.length, 3);
  assert.deepEqual(calls.poll.map(call => call.url), [1, 2, 3].map(n => `${upstream}/id-${n}`));
});

test('第二项失败停止创建', async () => {
  replies.poll = n => task(n === 2 ? 'Failed' : 'Success');
  assert.deepEqual(counts(await send({ n: 3 })), [400, 2, 2, 1]);
});

test('客户端断连中止在途轮询并停止后续创建', { timeout: 3000 }, async () => {
  const clientAbort = new AbortController();
  let stopped;
  const closed = new Promise(resolve => { stopped = resolve; });
  replies.poll = (n, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { reject(signal.reason); stopped(); }, { once: true });
    clientAbort.abort();
  });
  await assert.rejects(send({ n: 3 }, false, 'fake-key', clientAbort.signal), { name: 'AbortError' });
  await closed;
  await timers.setImmediate();
  assert.deepEqual([calls.create.length, calls.poll.length, calls.download.length], [1, 1, 0]);
});
