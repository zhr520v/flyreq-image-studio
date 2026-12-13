import express from 'express';
import multer from 'multer';
import timers from 'node:timers/promises';

const PORT = Number(process.env.PORT || 8080);
const LINKMODEL_BASE_URL = (process.env.LINKMODEL_BASE_URL || 'https://api.linkmodel.ai/v1').replace(/\/+$/, '');
const LINKMODEL_MODEL = process.env.LINKMODEL_MODEL || 'seedream-5.0-pro';
const POLL_TIMEOUT_MS = Number(process.env.POLL_TIMEOUT_MS ?? 900_000);
// 首次查询前必须等待 10 秒。监听前拒绝无效预算，避免创建后才发现无法查询。
if (!Number.isSafeInteger(POLL_TIMEOUT_MS) || POLL_TIMEOUT_MS <= 10_000) {
  throw new Error('POLL_TIMEOUT_MS must be a safe integer greater than 10000 milliseconds');
}
const MAX_IMAGES = 10;
const MAX_N = 4;

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024,
    files: MAX_IMAGES,
  },
});

app.disable('x-powered-by');
// 为请求设置跨域响应头；预检直接返回，其余请求交给后续中间件。
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.use(express.json({ limit: '100mb' }));

/** 按请求、响应和开始时间记录耗时，不输出请求体或查询参数。 */
function log(req, res, startedAt) {
  const ms = Date.now() - startedAt;
  console.log(`${req.method} ${req.path} ${res.statusCode} ${ms}ms`);
}

// 请求进入时开始计时，响应完成后记录结果并让路由正常处理。
app.use((req, res, next) => {
  const startedAt = Date.now();
  res.on('finish', () => log(req, res, startedAt));
  next();
});

/** 从请求读取 Bearer 密钥，缺失时返回环境变量中的后备值。 */
function apiKey(req) {
  const header = String(req.headers.authorization || '');
  if (header.toLowerCase().startsWith('bearer ')) {
    const value = header.slice(7).trim();
    if (value) return value;
  }
  return String(process.env.LINKMODEL_API_KEY || '').trim();
}

/** 用状态码、安全消息和错误类型构造可对外返回的异常。 */
function httpError(status, message, type = 'invalid_request_error') {
  const error = new Error(message);
  error.status = status;
  error.type = type;
  return error;
}

/** 将已有 JSON 引用归一为 HTTP 地址或非空 Base64，不在本地下载引用。 */
function normalizeImage(value) {
  const ref = typeof value === 'string' ? value : value?.image_url ?? value?.url ?? value?.b64_json;
  const text = typeof ref === 'string' ? ref.trim() : '';
  if (/^https?:\/\//i.test(text) && URL.canParse(text)) return text;
  const raw = text.replace(/^data:[^,]*,/i, '').replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.replace(/=+$/, '').length % 4 === 1) {
    throw httpError(400, 'Expected a non-empty image URL or Base64 reference');
  }
  return raw;
}

/** 按既有顺序合并正文和上传文件，返回校验后的参考图列表，禁止静默丢图。 */
function collectImages(body, files) {
  const images = [];
  for (const field of ['image', 'image[]', 'images']) {
    const value = body[field];
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) images.push(normalizeImage(item));
  }
  for (const file of files || []) {
    if (!['image', 'image[]', 'images'].includes(file.fieldname) || !file.buffer?.length) {
      throw httpError(400, 'Expected a non-empty image, image[] or images file');
    }
    images.push(file.buffer.toString('base64'));
  }
  if (images.length > MAX_IMAGES) {
    throw httpError(400, `LinkModel supports at most ${MAX_IMAGES} reference images`);
  }
  return images;
}

const RATIO_SIZES = {
  '1:1': '2048x2048',
  '4:3': '2048x1536',
  '3:4': '1536x2048',
  '16:9': '2048x1152',
  '9:16': '1152x2048',
  '3:2': '1920x1280',
  '2:3': '1280x1920',
  '21:9': '2048x878',
  '9:21': '878x2048',
};

/** 从请求和比例解析实际尺寸；有像素时不以舍入后的比例差异拒绝请求。 */
function resolveSize(body, ratio) {
  const raw = typeof body.size === 'string' ? body.size.trim().toLowerCase() : '';
  if (body.size !== undefined && raw !== 'auto') {
    if (!/^[1-9]\d*x[1-9]\d*$/.test(raw)) throw httpError(400, 'size must be WIDTHxHEIGHT or auto');
    const [width, height] = raw.split('x').map(Number);
    if (width > 2048 || height > 2048) {
      throw httpError(400, 'Seedream 5.0 Pro supports at most 2K (2048 on the long side); 4K is not supported');
    }
    return raw;
  }
  if (ratio === undefined || ratio === 'auto') return '2048x2048';
  if (typeof ratio !== 'string' || !Object.hasOwn(RATIO_SIZES, ratio)) {
    throw httpError(400, 'Unsupported aspect_ratio without an explicit pixel size');
  }
  return RATIO_SIZES[ratio];
}

/** 按 FlyReq 的规则将非固定边像素四舍五入到最接近的 16 倍数。 */
function roundSide(value) {
  return Math.max(16, Math.round(value / 16) * 16);
}

/** 从指定质量、已校验的像素和原始比例推断档位，不改尺寸、不推断计费。 */
function resolveQuality(body, size, ratio) {
  // 禁止重复字段或 JSON 对象通过字符串拼接绕过显式档位检查。
  if (typeof body.quality === 'object') throw httpError(400, 'quality must be a single value');
  const requested = String(body.quality || '').trim().toUpperCase();
  if (requested === '4K') throw httpError(400, '4K quality is not supported');
  if (requested === '1K' || requested === '2K') return requested;
  if (body.size === undefined || body.size.trim().toLowerCase() === 'auto') return '2K';

  const [width, height] = size.split('x').map(Number);
  // 只对明确的像素与比例重建两套预设。横竖方向也必须匹配，不能只比较面积或长边。
  if (typeof ratio === 'string' && /^[1-9]\d*:[1-9]\d*$/.test(ratio)) {
    const [x, y] = ratio.split(':').map(Number);
    const one = x > y ? width === roundSide(1024 * x / y) && height === 1024
      : width === 1024 && height === roundSide(1024 * y / x);
    const two = x > y ? width === 2048 && height === roundSide(2048 * y / x)
      : width === roundSide(2048 * x / y) && height === 2048;
    if (one !== two) return one ? '1K' : '2K';
  }
  // 例如 2:1 的两档均为 2048x1024，未提供比例或自定义尺寸也保持旧阈值。
  return Math.max(width, height) <= 1536 ? '1K' : '2K';
}

/** 从请求返回上游支持的文件格式，其他格式兼容为 PNG。 */
function resolveOutputFormat(body) {
  const value = String(body.output_format || body.outputFormat || '').trim().toLowerCase();
  if (value === 'jpeg' || value === 'jpg') return 'jpeg';
  return 'png';
}

/** 根据参考图和格式校验背景选项，自动模式返回未指定。 */
function resolveBackground(body, images, outputFormat) {
  const value = String(body.background || '').trim().toLowerCase();
  if (!value || value === 'auto') return undefined;
  if (value !== 'opaque' && value !== 'transparent') {
    throw httpError(400, 'background must be opaque or transparent');
  }
  if (value === 'transparent') {
    if (images.length !== 1) throw httpError(400, 'transparent background requires exactly 1 reference image');
    if (outputFormat !== 'png') throw httpError(400, 'transparent background requires output_format=png');
  }
  return value;
}

/** 只接受完整整数或数字串；缺省返回一张，不截断或钳制非法数量。 */
function resolveN(value = 1) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n < 1 || n > MAX_N) throw httpError(400, `n must be an integer from 1 to ${MAX_N}`);
  return n;
}

/** 校验请求的模型标识，返回适配器唯一支持的模型。 */
function resolveModel(body) {
  const requested = String(body.model || LINKMODEL_MODEL).trim();
  if (requested && requested !== LINKMODEL_MODEL) {
    throw httpError(400, `This adapter only supports ${LINKMODEL_MODEL}`);
  }
  return LINKMODEL_MODEL;
}

/** 将上游文本解析为对象；不把原文、签名地址或 HTTP 成功码带入错误响应。 */
function readJson(text, message) {
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    throw httpError(502, message, 'upstream_error');
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw httpError(502, message, 'upstream_error');
  return result;
}

/** 每个输出仅提交一次，返回任务编号；任何不确定结果都不自动重放创建。 */
async function createTask({ key, prompt, size, quality, images, outputFormat, background, watermark, signal }) {
  const payload = {
    model: LINKMODEL_MODEL,
    prompt,
    quality,
    size,
    max_images: 1,
    output_format: outputFormat,
    watermark: Boolean(watermark),
  };
  if (images.length) payload.images = images;
  if (background) payload.background = background;

  const uncertain = '创建受理状态不确定，请先核查上游任务';
  const timeout = AbortSignal.timeout(120_000);
  let response, text;
  try {
    // 禁止 307/308 自动重放；读取响应体也受同一超时约束。
    response = await fetch(`${LINKMODEL_BASE_URL}/images/generations`, {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([signal, timeout]),
    });
    text = await response.text();
  } catch (error) {
    signal.throwIfAborted();
    const timedOut = timeout.aborted || error.name === 'TimeoutError';
    throw httpError(timedOut ? 504 : 502, uncertain, timedOut ? 'timeout_error' : 'upstream_error');
  }
  if (!response.ok) {
    // 网关超时不能证明任务未被受理，仍只返回错误，不重复提交。
    if ([408, 504].includes(response.status)) throw httpError(504, uncertain, 'timeout_error');
    const status = [400, 401, 429].includes(response.status) ? response.status : 502;
    throw httpError(status, status === 502 ? uncertain : 'LinkModel rejected the request', 'upstream_error');
  }
  const result = readJson(text, uncertain);
  if (!Number.isInteger(result.code)) throw httpError(502, uncertain, 'upstream_error');
  if (result.code !== 0) {
    const status = [401, 429].includes(result.code) ? result.code : 400;
    throw httpError(status, `LinkModel rejected the request (code ${result.code})`, 'upstream_error');
  }
  const taskId = result.data?.task_id;
  if (typeof taskId !== 'string' || !taskId.trim()) throw httpError(502, uncertain, 'upstream_error');
  return taskId;
}

/** 返回阶段剩余毫秒数；客户端断开优先于超时，不再发起请求。 */
function remaining(deadline, signal) {
  signal.throwIfAborted();
  const ms = deadline - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) throw httpError(504, 'Upstream deadline exceeded', 'timeout_error');
  return ms;
}

/** 在剩余预算内等待指定毫秒数，截止后直接抛错而不再访问上游。 */
async function wait(ms, deadline, signal) {
  await timers.setTimeout(Math.min(ms, remaining(deadline, signal)), undefined, { signal });
  remaining(deadline, signal);
}

/** 将 Retry-After 的秒数或 HTTP 日期转换为最短等待毫秒数，无效时返回零。 */
function retryDelay(value) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : 0;
}

/** 单次 GET 返回正文或建议等待时间；仅暂态状态及传输故障可由调用方重试。 */
async function readGet(url, headers, deadline, signal, image = false) {
  // 下载可用完整剩余预算，不预留重试时间；轮询单次仍限制为 60 秒。
  const budget = remaining(deadline, signal);
  const timeout = AbortSignal.timeout(image ? budget : Math.min(60_000, budget));
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.any([signal, timeout]) });
    // 先按状态分流，避免网关 HTML 在 JSON 解析时吞掉暂态重试机会。
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      if ([408, 429].includes(response.status) || response.status >= 500) {
        return { retry: retryDelay(response.headers.get('retry-after')) };
      }
      throw httpError(502, `Upstream GET failed (HTTP ${response.status})`, 'upstream_error');
    }
    if (image && !response.headers.get('content-type')?.toLowerCase().startsWith('image/')) {
      response.body?.cancel().catch(() => {});
      throw httpError(502, 'Generated asset is not an image', 'upstream_error');
    }
    const value = image ? Buffer.from(await response.arrayBuffer()) : await response.text();
    remaining(deadline, signal);
    // 空图片视为下载未完成，只能沿用原签名地址和剩余下载次数。
    if (image && value.length === 0) return { retry: 0 };
    return { value };
  } catch (error) {
    signal.throwIfAborted();
    if (error.status) throw error;
    // 响应头之后仍可能断流，和建连失败一样只重试本次 GET。
    return { retry: 0, timedOut: timeout.aborted || error.name === 'TimeoutError' };
  }
}

/** 用任务编号轮询，返回第一张结果的原始签名地址；业务终态不重试。 */
async function pollTask(key, taskId, signal) {
  const startedAt = Date.now();
  const deadline = startedAt + POLL_TIMEOUT_MS;
  const url = `${LINKMODEL_BASE_URL}/images/generations/${encodeURIComponent(taskId)}`;
  await wait(10_000, deadline, signal);
  while (true) {
    const { value, retry } = await readGet(url, { Authorization: `Bearer ${key}` }, deadline, signal);
    if (retry === undefined) {
      const result = readJson(value, 'Invalid task response');
      if (result.code !== 0) throw httpError(502, 'LinkModel task query failed', 'upstream_error');
      const { status, output_images: outputs } = result.data || {};
      if (status === 'Success') {
        const asset = Array.isArray(outputs) && outputs.find(item => typeof item === 'string' && item.trim());
        if (!asset) throw httpError(502, 'LinkModel task succeeded but returned no output_images', 'upstream_error');
        return asset;
      }
      if (status === 'Failed' || status === 'Cancelled') throw httpError(400, `LinkModel task ${status}`, 'upstream_error');
      if (status !== 'Pending' && status !== 'Processing') throw httpError(502, 'Unknown task status', 'upstream_error');
    }
    const elapsed = Date.now() - startedAt;
    const interval = elapsed < 60_000 ? 3_000 : elapsed < 180_000 ? 6_000 : 10_000;
    await wait(Math.max(interval, retry ?? 0), deadline, signal);
  }
}

/** 在原签名地址上最多下载三次，返回图片缓冲区；绝不附带模型密钥。 */
async function downloadImage(url, signal) {
  const deadline = Date.now() + 120_000;
  const headers = { 'User-Agent': 'flyreq-linkmodel-adapter/1.0' };
  for (let attempt = 1; ; attempt += 1) {
    const { value, retry, timedOut } = await readGet(url, headers, deadline, signal, true);
    if (retry === undefined) return value;
    if (attempt === 3) throw httpError(timedOut ? 504 : 502, 'Image download failed', timedOut ? 'timeout_error' : 'upstream_error');
    await wait(Math.max(1000, retry), deadline, signal);
  }
}

/** 用校验后的输入完成一次创建、轮询与下载，返回兼容的单图结果。 */
async function generateOne(input) {
  const taskId = await createTask(input);
  const url = await pollTask(input.key, taskId, input.signal);
  const buffer = await downloadImage(url, input.signal);
  return {
    b64_json: buffer.toString('base64'),
    revised_prompt: input.prompt,
  };
}

/** 在首次创建前集中校验请求，返回整批共享的参数。 */
function buildRequest(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) throw httpError(400, 'prompt is required');
  const model = resolveModel(body);
  const images = collectImages(body, req.files);
  if (req.route.path === '/v1/images/edits' && !images.length) throw httpError(400, 'edits requires at least one image');
  const rawRatio = body.aspect_ratio ?? body.aspectRatio;
  const ratio = typeof rawRatio === 'string' ? rawRatio.trim() : rawRatio;
  const size = resolveSize(body, ratio);
  const quality = resolveQuality(body, size, ratio);
  const outputFormat = resolveOutputFormat(body);
  const background = resolveBackground(body, images, outputFormat);
  const n = resolveN(body.n);
  const watermark = body.watermark === true || body.watermark === 'true';
  return { model, prompt, images, size, quality, outputFormat, background, n, watermark };
}

/** 串行生成请求的图片并返回一个 JSON；失败或断连后不再创建后续任务。 */
async function handleGenerate(req, res, next) {
  const controller = new AbortController();
  const { signal } = controller;
  // 正常关闭不触发取消；异常关闭只能停止本地工作，不能撤销上游已受理任务。
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  try {
    const key = apiKey(req);
    if (!key) throw httpError(401, 'Missing LinkModel API key (Authorization: Bearer ...)', 'authentication_error');
    const input = buildRequest(req);
    const data = [];
    for (let index = 0; index < input.n; index += 1) {
      signal.throwIfAborted();
      data.push(await generateOne({ key, ...input, signal }));
    }
    res.json({
      created: Math.floor(Date.now() / 1000),
      data,
      output_format: input.outputFormat,
    });
  } catch (error) {
    if (!signal.aborted) next(error);
  }
}

// 健康检查返回当前模型和存活状态。
app.get('/healthz', (req, res) => {
  res.json({ ok: true, model: LINKMODEL_MODEL });
});

// 模型发现接口返回唯一可用模型。
app.get('/v1/models', (req, res) => {
  res.json({
    object: 'list',
    data: [{ id: LINKMODEL_MODEL, object: 'model', created: 0, owned_by: 'linkmodel' }],
  });
});

// 生成接受 JSON，编辑另支持 multipart；均由同一处理器返回非流式结果。
app.post('/v1/images/generations', handleGenerate);
app.post('/v1/images/edits', upload.any(), handleGenerate);

// 将上传限制和适配器异常映射为安全的错误响应，不记录底层异常或请求内容。
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const uploadError = error instanceof multer.MulterError;
  const status = uploadError ? (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : Number(error.status) || 500;
  const safe = ['invalid_request_error', 'authentication_error', 'upstream_error', 'timeout_error'].includes(error.type);
  const message = safe || uploadError ? error.message : 'Request failed';
  if (status >= 500) console.error(`[adapter] ${req.method} ${req.path}: HTTP ${status}`);
  res.status(status).json({
    error: {
      message,
      type: safe ? error.type : 'invalid_request_error',
      code: status,
    },
  });
});

// 服务开始监听后仅记录端口与模型名。
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`flyreq-linkmodel-adapter listening on :${PORT} (model=${LINKMODEL_MODEL})`);
});

server.requestTimeout = 20 * 60 * 1000;
server.headersTimeout = 25 * 60 * 1000;
server.keepAliveTimeout = 65 * 1000;

/** 收到终止信号后关闭监听，十秒内未退出则强制结束进程。 */
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
