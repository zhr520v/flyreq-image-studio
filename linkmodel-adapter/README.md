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
- `POST /v1/images/edits` (multipart)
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
| `size` (`WIDTHxHEIGHT`) | `size` |
| `aspect_ratio` when `size` is absent | converted to a 2K pixel size |
| `quality` | ignored; derived as `1K` / `2K` from `size` |
| `image` / `images` | `images` (URL or raw Base64) |
| `output_format` | `png` / `jpeg` (WebP is converted to PNG) |
| `background` | `opaque` / `transparent` |
| `n` | split into up to 4 LinkModel tasks |

Limits:

- Seedream 5.0 Pro supports **1K / 2K**, not 4K. Requests above 2048px on either
  side are rejected with a clear error.
- At most **10** reference images.
- `max_images` is always `1`; each task returns one image.
- Transparent background requires exactly one reference image and PNG output.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | Listen port |
| `LINKMODEL_API_KEY` | empty | Fallback key if FlyReq does not send one |
| `LINKMODEL_BASE_URL` | `https://api.linkmodel.ai/v1` | Upstream base URL |
| `LINKMODEL_MODEL` | `seedream-5.0-pro` | Model ID |
| `POLL_TIMEOUT_MS` | `900000` | Task polling timeout (15 min) |

## Health check

```bash
curl http://localhost:8080/healthz
# {"ok":true,"model":"seedream-5.0-pro"}
```
