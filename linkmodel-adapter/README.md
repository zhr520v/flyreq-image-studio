# FlyReq × LinkModel Seedream 5.0 Pro Adapter

A small OpenAI-compatible image API adapter that lets **FlyReq Image Studio** use
[LinkModel Seedream 5.0 Pro](https://www.linkmodel.ai/models/seedream-5.0-pro)
without modifying FlyReq.

LinkModel's native image API is asynchronous:

1. `POST /v1/images/generations` returns a `task_id`.
2. Poll `GET /v1/images/generations/{task_id}` until `status=Success`.
3. Download the signed URL from `data.output_images`.

This adapter hides that lifecycle behind the synchronous OpenAI Images shape:

- `POST /v1/images/generations` (JSON)
- `POST /v1/images/edits` (multipart or JSON references, at least one image)
- `GET /v1/models`
- `GET /healthz`

It returns images as `data[].b64_json`, so FlyReq can save them directly and
LinkModel's signed URLs do not expire before use.

## Run with Docker

```bash
docker build -t flyreq-linkmodel-adapter .
docker run --rm -p 8080:8080 \
  -e LINKMODEL_API_KEY="$(cat ./linkmodel-key.txt)" \
  flyreq-linkmodel-adapter
```

Or use Compose:

```bash
LINKMODEL_API_KEY=your_key docker compose up -d --build
```

The adapter forwards the incoming `Authorization: Bearer ...` header to
LinkModel. If FlyReq already stores the LinkModel key in its API Key field, you
can leave `LINKMODEL_API_KEY` empty. The environment variable is only a fallback.

## Configure FlyReq

In FlyReq's image model settings:

- Protocol: **OpenAI Images**
- Base URL: `http://<adapter-host>:8080`
- Model: `seedream-5.0-pro`
- API Key: your **LinkModel** key
- Max output size: **2K** (Seedream 5.0 Pro does not support 4K)

FlyReq will call `/v1/images/generations` and `/v1/images/edits` on the adapter;
the adapter calls LinkModel and polls the task.

## Supported parameters

| FlyReq / OpenAI field | LinkModel mapping |
| --- | --- |
| `prompt` | `prompt` |
| `size` | Positive `WIDTHxHEIGHT`, at most 2048 per side; explicit pixels take precedence. |
| `aspect_ratio` | For missing or `auto` size, map a known ratio to pixels; absent/`auto` ratio defaults to `2048x2048`. Reject unmapped ratios in this mode. |
| `quality` | Explicit `1K`/`2K` wins after size validation. OpenAI `auto`/`low`/`medium`/`high` use the compatibility rules below. No `4K`. |
| `image` / `image[]` / `images` | Up to 10 references: non-empty multipart files (20 MiB limit each), HTTP(S) URLs or Base64. Only generations allow no references. |
| `output_format` | `png` / `jpeg` (WebP requests use PNG) |
| `background` | `opaque` / `transparent`; transparency requires exactly one reference and PNG output. |
| `n` | Integer or complete integer string from 1 through 4, default 1. Sequential tasks with `max_images=1`. |
| `stream` | Always a single JSON response, even for `true`; no SSE. |

### FlyReq compatibility

With both explicit pixels and a ratio, the adapter reproduces FlyReq's two
presets (1K short side 1024, 2K long side 2048, other side rounded to 16).
Only a unique match selects that tier. For example, `1824x1024` + `16:9` is
1K, `2048x1152` + `16:9` is 2K, and portrait dimensions work analogously.
Ambiguous (`2048x1024` + `2:1`), unmatched or ratio-less pixel requests keep
the legacy threshold: long side ≤1536 means 1K, otherwise 2K. Missing or
`auto` size defaults to 2K. Neither `auto` nor an unsupported tier is sent.
This is a compatibility policy, **not a billing guarantee**; area-based
[pricing](https://www.linkmodel.ai/models/seedream-5.0-pro) does not establish the requested quality.

### Failure and retry boundaries

One creation POST per output, with no redirect replay or automatic resubmission.
On an uncertain result, check upstream tasks before submitting again. A batch
stops at the first error without returning partial results. Disconnecting stops
local work, not tasks already accepted. Separate client requests are not deduplicated.

Polling waits 10 seconds, then uses 3/6/10-second intervals at the 1/3-minute
boundaries. GET transport failures, 408, 429, 5xx and empty image bodies are
retried within the remaining budget, respecting `Retry-After`. Downloads reuse
the signed URL without Bearer credentials for at most three attempts within
120 seconds. Each attempt may use all remaining time. No URL refresh.

References: [creation](https://docs.linkmodel.ai/api-reference/bytedance/seedream-50-pro),
[polling](https://docs.linkmodel.ai/api-reference/image/query-image-task),
[OpenAI edits](https://developers.openai.com/api/reference/resources/images/methods/edit/),
[RFC 9110 §9.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)
and [§10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3).

### Tests

In the adapter directory, use Node 22 and run `npm ci --ignore-scripts` then
`npm test`. Tests use local HTTP and an in-memory upstream, not a model key.
The image workflow runs these tests before login. Only `master` publishes
`latest`; other manually selected branches publish the short SHA tag only.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | Listen port |
| `LINKMODEL_API_KEY` | empty | Fallback key if FlyReq does not send one |
| `LINKMODEL_BASE_URL` | `https://api.linkmodel.ai/v1` | Upstream base URL |
| `LINKMODEL_MODEL` | `seedream-5.0-pro` | Model ID |
| `POLL_TIMEOUT_MS` | `900000` | Polling budget in milliseconds (15 min). Must be a safe integer greater than `10000` to allow the initial wait. Invalid values such as `15m`, `900_000` or `10000` stop startup before listening. |

## Health check

```bash
curl http://localhost:8080/healthz
# {"ok":true,"model":"seedream-5.0-pro"}
```
