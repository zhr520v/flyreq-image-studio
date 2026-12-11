import express from 'express';
import multer from 'multer';

const PORT = Number(process.env.PORT || 8080);
const LINKMODEL_BASE_URL = (process.env.LINKMODEL_BASE_URL || 'https://api.linkmodel.ai/v1').replace(/\/+$/, '');
const LINKMODEL_MODEL = process.env.LINKMODEL_MODEL || 'seedream-5.0-pro';
const POLL_TIMEOUT_MS = Number(process.env.POLL_TIMEOUT_MS || 15 * 60 * 1000);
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
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.use(express.json({ limit: '100mb' }));

function log(req, res, startedAt) {
  const ms = Date.now() - startedAt;
  console.log(`${req.method} ${req.path} ${res.statusCode} ${ms}ms`);
}

app.use((req, res, next) => {
  const startedAt = Date.now();
  res.on('finish', () => log(req, res, startedAt));
  next();
});

function apiKey(req) {
  const header = String(req.headers.authorization || '');
  if (header.toLowerCase().startsWith('bearer ')) {
    const value = header.slice(7).trim();
    if (value) return value;
  }
  return String(process.env.LINKMODEL_API_KEY || '').trim();
}

function httpError(status, message, type = 'invalid_request_error') {
  const error = new Error(message);
  error.status = status;
  error.type = type;
  return error;
}

function stripDataUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('data:')) {
    const comma = text.indexOf(',');
    return comma >= 0 ? text.slice(comma + 1) : '';
  }
  return text;
}

function normalizeImage(value) {
  if (typeof value === 'string') return stripDataUrl(value);
  if (value && typeof value === 'object') {
    if (typeof value.image_url === 'string') return stripDataUrl(value.image_url);
    if (typeof value.url === 'string') return stripDataUrl(value.url);
    if (typeof value.b64_json === 'string') return stripDataUrl(value.b64_json);
  }
  return '';
}

function collectImages(body, files) {
  const images = [];
  const candidates = [];

  if (Array.isArray(body.image)) candidates.push(...body.image);
  else if (body.image !== undefined) candidates.push(body.image);

  if (Array.isArray(body.images)) candidates.push(...body.images);
  else if (body.images !== undefined) candidates.push(body.images);

  for (const candidate of candidates) {
    const image = normalizeImage(candidate);
    if (image) images.push(image);
  }

  for (const file of files || []) {
    if (!file || !file.buffer) continue;
    if (file.fieldname !== 'image' && file.fieldname !== 'image[]' && file.fieldname !== 'images') continue;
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

function resolveSize(body) {
  const raw = String(body.size || '').trim().toLowerCase();
  if (/^[1-9]\d*x[1-9]\d*$/.test(raw)) {
    const [width, height] = raw.split('x').map(Number);
    if (width > 2048 || height > 2048) {
      throw httpError(400, 'Seedream 5.0 Pro supports at most 2K (2048 on the long side); 4K is not supported');
    }
    return `${width}x${height}`;
  }

  const ratio = String(body.aspect_ratio || body.aspectRatio || '').trim();
  if (RATIO_SIZES[ratio]) return RATIO_SIZES[ratio];

  return '2048x2048';
}

function resolveQuality(body, size) {
  const requested = String(body.quality || '').trim().toUpperCase();
  if (requested === '1K' || requested === '2K') return requested;
  const [width, height] = size.split('x').map(Number);
  return Math.max(width, height) <= 1536 ? '1K' : '2K';
}

function resolveOutputFormat(body) {
  const value = String(body.output_format || body.outputFormat || '').trim().toLowerCase();
  if (value === 'jpeg' || value === 'jpg') return 'jpeg';
  return 'png';
}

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

function resolveN(value) {
  const n = Number.parseInt(String(value ?? '1'), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, MAX_N);
}

function resolveModel(body) {
  const requested = String(body.model || LINKMODEL_MODEL).trim();
  if (requested && requested !== LINKMODEL_MODEL) {
    throw httpError(400, `This adapter only supports ${LINKMODEL_MODEL}`);
  }
  return LINKMODEL_MODEL;
}

async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(response.status || 502, text.slice(0, 1000) || 'Upstream returned non-JSON response', 'upstream_error');
  }
}

function upstreamMessage(payload) {
  if (!payload || typeof payload !== 'object') return 'LinkModel request failed';
  if (typeof payload.msg === 'string' && payload.msg.trim()) return payload.msg.trim();
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
  if (payload.error && typeof payload.error.message === 'string') return payload.error.message;
  if (payload.data && typeof payload.data.msg === 'string' && payload.data.msg.trim()) return payload.data.msg.trim();
  return 'LinkModel request failed';
}

async function createTask({ key, prompt, size, quality, images, outputFormat, background, watermark }) {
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

  const response = await fetch(`${LINKMODEL_BASE_URL}/images/generations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });

  const result = await readJson(response);

  if (!response.ok) {
    const status = response.status === 401 ? 401 : response.status === 429 ? 429 : 502;
    throw httpError(status, upstreamMessage(result), 'upstream_error');
  }
  if (result.code !== 0) {
    const status = result.code === 401 ? 401 : result.code === 429 ? 429 : 400;
    throw httpError(status, upstreamMessage(result), 'upstream_error');
  }
  const taskId = result.data && result.data.task_id;
  if (!taskId) throw httpError(502, 'LinkModel did not return a task_id', 'upstream_error');
  return taskId;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollTask(key, taskId) {
  const startedAt = Date.now();
  await sleep(10_000);

  while (true) {
    if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
      throw httpError(504, `LinkModel task ${taskId} polling timed out after ${Math.round(POLL_TIMEOUT_MS / 1000)}s`, 'timeout_error');
    }

    let response;
    try {
      response = await fetch(`${LINKMODEL_BASE_URL}/images/generations/${encodeURIComponent(taskId)}`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      await sleep(3_000);
      continue;
    }
    const result = await readJson(response);

    if (!response.ok) {
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        await sleep(3_000);
        continue;
      }
      throw httpError(502, upstreamMessage(result), 'upstream_error');
    }
    if (result.code !== 0) {
      throw httpError(502, upstreamMessage(result), 'upstream_error');
    }

    const data = result.data || {};
    const status = data.status;

    if (status === 'Success') {
      const outputs = Array.isArray(data.output_images) ? data.output_images.filter(Boolean) : [];
      if (!outputs.length) throw httpError(502, 'LinkModel task succeeded but returned no output_images', 'upstream_error');
      return outputs[0];
    }
    if (status === 'Failed' || status === 'Cancelled') {
      throw httpError(400, data.msg || result.message || `LinkModel task ${status}`, 'upstream_error');
    }
    if (status !== 'Pending' && status !== 'Processing') {
      throw httpError(502, `LinkModel returned unknown status: ${String(status)}`, 'upstream_error');
    }

    const elapsed = Date.now() - startedAt;
    const interval = elapsed < 60_000 ? 3_000 : elapsed < 180_000 ? 6_000 : 10_000;
    await sleep(interval);
  }
}

async function downloadImage(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'flyreq-linkmodel-adapter/1.0' },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw httpError(502, `Failed to download generated image (HTTP ${response.status})`, 'upstream_error');
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (!type.startsWith('image/')) throw httpError(502, 'Generated asset is not an image', 'upstream_error');
  const buffer = Buffer.from(await response.arrayBuffer());
  return { buffer, mimeType: type.split(';')[0].trim() };
}

async function generateOne({ key, prompt, size, quality, images, outputFormat, background, watermark }) {
  const taskId = await createTask({ key, prompt, size, quality, images, outputFormat, background, watermark });
  const url = await pollTask(key, taskId);
  const { buffer } = await downloadImage(url);
  return {
    b64_json: buffer.toString('base64'),
    revised_prompt: prompt,
  };
}

function buildRequest(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) throw httpError(400, 'prompt is required');
  const model = resolveModel(body);
  const images = collectImages(body, req.files);
  const size = resolveSize(body);
  const quality = resolveQuality(body, size);
  const outputFormat = resolveOutputFormat(body);
  const background = resolveBackground(body, images, outputFormat);
  const n = resolveN(body.n);
  const watermark = body.watermark === true || body.watermark === 'true';
  return { model, prompt, images, size, quality, outputFormat, background, n, watermark };
}

async function handleGenerate(req, res, next) {
  try {
    const key = apiKey(req);
    if (!key) throw httpError(401, 'Missing LinkModel API key (Authorization: Bearer ...)', 'authentication_error');
    const input = buildRequest(req);
    const data = [];
    for (let index = 0; index < input.n; index += 1) {
      data.push(await generateOne({ key, ...input }));
    }
    res.json({
      created: Math.floor(Date.now() / 1000),
      data,
      output_format: input.outputFormat,
    });
  } catch (error) {
    next(error);
  }
}

app.get('/healthz', (req, res) => {
  res.json({ ok: true, model: LINKMODEL_MODEL });
});

app.get('/v1/models', (req, res) => {
  res.json({
    object: 'list',
    data: [{ id: LINKMODEL_MODEL, object: 'model', created: 0, owned_by: 'linkmodel' }],
  });
});

app.post('/v1/images/generations', handleGenerate);
app.post('/v1/images/edits', upload.any(), handleGenerate);

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number(error.status) || (error.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  const message = error.code === 'LIMIT_FILE_SIZE'
    ? 'Reference image exceeds the 20 MB per-file limit'
    : error.message || 'Internal adapter error';
  if (status >= 500) console.error(`[adapter] ${req.method} ${req.path}: ${message}`);
  res.status(status).json({
    error: {
      message,
      type: error.type || (status === 401 ? 'authentication_error' : 'invalid_request_error'),
      code: status,
    },
  });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`flyreq-linkmodel-adapter listening on :${PORT} (model=${LINKMODEL_MODEL})`);
});

server.requestTimeout = 20 * 60 * 1000;
server.headersTimeout = 25 * 60 * 1000;
server.keepAliveTimeout = 65 * 1000;

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
