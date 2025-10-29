# Video Worker

Video Worker is a lightweight Express + TypeScript service that proxies Google GenAI's Veo video generation API. It accepts an image plus prompt, requests an animated video, optionally stores the result in S3, and notifies clients synchronously or via callbacks.

## Key Features

- `/jobs` endpoint that accepts either an image URL or raw base64 input, optional prompt/config, and returns a generated MP4.
- Multiple download fallbacks to ensure the video is retrieved even when the SDK response varies.
- Optional S3 upload and callback notifications (with bearer token and HMAC support).
- Dockerfile for production builds and Terraform definitions (`infra/`) to deploy on AWS (ECR, ECS, ALB, CloudWatch, S3, CloudFront, SSM).

## Prerequisites

- Node.js 20+ and npm.
- Google GenAI API key with access to the `veo-3.1-generate-preview` model.
- (Optional) AWS credentials if you plan to upload results to S3 or deploy the Terraform stack.

## Setup

1. Install dependencies:
   ```bash
   npm ci
   ```
2. Copy the sample environment file and fill in the required secrets:
   ```bash
   cp .env.sample .env
   ```
   Required variables:
   - `GOOGLE_API_KEY` – Google Generative AI key.
   - `ACCESS_TOKEN` – Shared secret clients must present via `Authorization: Bearer`.
   - `PORT` – HTTP port (default `8080`).

   Optional variables:
   - `LOG_LEVEL` (`debug`, `info`, `warn`).
   - `AWS_REGION`, `BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` for S3 uploads.
   - `CALLBACK_HMAC_SECRET` to sign callback payloads.
   - `S3_CDN_BASE` if serving generated videos via a CDN.

## Local Development

- Start the TypeScript watcher:
  ```bash
  npm run dev
  ```
- Build once:
  ```bash
  npm run build
  ```
- Run the compiled server:
  ```bash
  npm start
  ```

## Docker

- Build a local image:
  ```bash
  npm run docker:build
  ```
- Run with Docker Compose (uses `.env`):
  ```bash
  docker compose up
  ```

## API Overview

All non-health endpoints require `Authorization: Bearer <ACCESS_TOKEN>`; requests without the correct token receive HTTP 401.

### Health Check

`GET /health` → `{ "ok": true }`

### Submit Job

`POST /jobs`

Request body fields (all optional unless noted):

| Field            | Type    | Description                                                                                                        |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| `imageUrl`       | string  | Public URL to a PNG/JPG source image. Required if `imageBase64` omitted.                                           |
| `imageBase64`    | string  | Raw base64 string (without `data:` prefix). Required if `imageUrl` omitted.                                        |
| `prompt`         | string  | Prompt text fed to the Veo model. Defaults to a cinematic animation instruction.                                   |
| `config`         | object  | Extra options forwarded to `generateVideos` (e.g. `{ aspectRatio: "16:9" }`).                                      |
| `wait`           | boolean | If `true`, request blocks until Veo finishes and responds with the result. Otherwise returns HTTP 202 immediately. |
| `callback_url`   | string  | URL to receive POST callbacks when the job finishes (works for success or error).                                  |
| `callback_token` | string  | Secret used as `Authorization: Bearer <token>` on callbacks.                                                       |
| `callback_extra` | object  | Arbitrary JSON merged into the success payload.                                                                    |
| `s3_key_prefix`  | string  | Prefix for uploaded objects when S3 storage is enabled.                                                            |

When `wait=false` (default) the server responds with:

```json
{
  "ok": true,
  "status": "queued",
  "note": "Will callback on completion"
}
```

and later posts to `callback_url` with either the success payload or an error. If `wait=true`, the HTTP response contains the payload directly:

```json
{
  "ok": true,
  "model": "veo-3.1-generate-preview",
  "result": {
    "storage": "s3",
    "bucket": "your-bucket",
    "key": "path/to/video.mp4"
  },
  "operationName": "operations/...",
  "callback_extra": { "...": "..." }
}
```

If S3 is not configured, `result.storage` will be `"buffer"` and include the video byte size instead.

Callbacks include an `X-Signature` header when `CALLBACK_HMAC_SECRET` is set. The value is an `sha256` HMAC of the JSON body.

## Terraform Deployment (Optional)

The `infra/` folder contains Terraform modules that provision:

- ECR repository, ECS Fargate service, Application Load Balancer.
- CloudWatch log group and IAM roles/policies.
- S3 bucket plus CloudFront distribution to host generated videos.
- SSM parameters for secrets.

Update variables in `infra/terraform.tfvars` (or supply via CLI), then:

```bash
cd infra
terraform init
terraform apply
```

## Logging & Observability

- Log verbosity is controlled by `LOG_LEVEL`.
- Health checks are exposed at `/health` and the Dockerfile includes an HTTP health check.

## Contributing / Testing

Currently there are no automated tests. Consider adding integration tests that mock the Veo APIs or record fixtures before contributing major changes.
