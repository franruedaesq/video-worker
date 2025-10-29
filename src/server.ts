// src/server.ts
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GoogleGenAI } from '@google/genai';
import express from 'express';
import fetch from 'node-fetch';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type GenerateRequest = {
  imageUrl?: string; // URL pública de la imagen
  imageBase64?: string; // Base64 sin "data:..."
  prompt?: string;
  config?: Record<string, any>; // ej: { aspectRatio: "16:9", negativePrompt: "..." }
  wait?: boolean; // true => responde al completar
  callback_url?: string; // POST al terminar
  callback_token?: string; // Authorization: Bearer <token>
  callback_extra?: Record<string, any>;
  s3_key_prefix?: string; // prefijo opcional en S3
};

const PORT = parseInt(process.env.PORT || '8080', 10);
const BUCKET = process.env.BUCKET || ''; // si vacío, no guarda en S3
const AWS_REGION =
  process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'eu-central-1';
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || '';
const CALLBACK_HMAC_SECRET = process.env.CALLBACK_HMAC_SECRET || '';
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const LOG_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();

if (!GOOGLE_API_KEY) {
  console.error('GOOGLE_API_KEY required');
  process.exit(1);
}
if (!ACCESS_TOKEN) {
  console.error('ACCESS_TOKEN required');
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '25mb' }));
app.use((req, res, next) => {
  if (req.path === '/health') return next();

  const authHeader = req.get('authorization') || '';
  if (authHeader !== `Bearer ${ACCESS_TOKEN}`) {
    warn(`Unauthorized request ${req.method} ${req.path}`);
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }

  return next();
});

const s3 = BUCKET ? new S3Client({ region: AWS_REGION }) : null;
const ai = new GoogleGenAI({ apiKey: GOOGLE_API_KEY });

// -------- utils --------
function log(...args: any[]) {
  if (LOG_LEVEL === 'debug') console.log(...args);
}
function info(...args: any[]) {
  if (LOG_LEVEL === 'debug' || LOG_LEVEL === 'info') console.log(...args);
}
function warn(...args: any[]) {
  console.warn(...args);
}
function errlog(...args: any[]) {
  console.error(...args);
}
function assert(cond: any, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function fetchBuffer(url: string): Promise<Buffer> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`fetch image failed: ${r.status}`);
  const ab = await r.arrayBuffer();
  return Buffer.from(ab);
}
async function loadImageBytes(input: {
  imageUrl?: string;
  imageBase64?: string;
}): Promise<{ buf: Buffer; mime: string }> {
  const { imageUrl, imageBase64 } = input;
  if (imageBase64) {
    const mime = imageBase64.startsWith('/') ? 'image/png' : 'image/jpeg';
    return { buf: Buffer.from(imageBase64, 'base64'), mime };
  }
  assert(imageUrl, 'Provide imageUrl or imageBase64');
  const buf = await fetchBuffer(imageUrl!);
  const lower = (imageUrl || '').toLowerCase();
  const mime = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
  return { buf, mime };
}
function hmacSignature(body: any): string {
  if (!CALLBACK_HMAC_SECRET) return '';
  const str = typeof body === 'string' ? body : JSON.stringify(body);
  return crypto
    .createHmac('sha256', CALLBACK_HMAC_SECRET)
    .update(str)
    .digest('hex');
}
function looksLikeMp4(buf: Buffer) {
  if (!buf || buf.length < 64) return false;
  const s = buf.slice(0, 64).toString('latin1');
  return s.includes('ftyp');
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// -------- routes --------
app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/jobs', async (req, res) => {
  const {
    imageUrl,
    imageBase64,
    prompt,
    config,
    wait,
    callback_url,
    callback_token,
    callback_extra,
    s3_key_prefix,
  } = (req.body ?? {}) as GenerateRequest;

  const rid = crypto.randomUUID();
  info(`[${rid}] /jobs start`);

  try {
    assert(imageUrl || imageBase64, 'Provide imageUrl or imageBase64');

    // 1) Cargar imagen
    const { buf, mime } = await loadImageBytes({ imageUrl, imageBase64 });
    const filename = `input.${mime === 'image/png' ? 'png' : 'jpg'}`;
    log(`[${rid}] image loaded bytes=${buf.byteLength} mime=${mime}`);

    // 2) generateVideos — intentos: base64 -> fileData -> file
    const base64 = buf.toString('base64');
    info(`[${rid}] prepared base64: len=${base64.length}, mime=${mime}`);

    let operation: any | null = null;

    // A) image = { imageBytes: string, mimeType }
    try {
      info(`[${rid}] trying A: image={imageBytes:string,mimeType}`);
      operation = await ai.models.generateVideos({
        model: 'veo-3.1-generate-preview',
        prompt:
          prompt ||
          'Add smooth, natural and fluid animation. Keep it realistic and cinematic.',
        image: { imageBytes: base64, mimeType: mime } as any,
        ...(config ? { config } : {}),
      });
      info(`[${rid}] A accepted, op.name=${operation?.name || 'n/a'}`);
    } catch (eA) {
      warn(`[${rid}] A failed ->`, (eA as any)?.message || eA);
    }

    // B) upload + fileData (fileUri = files/<id>)
    if (!operation) {
      info(`[${rid}] uploading file via SDK...`);
      const file = new File([new Uint8Array(buf)], filename, { type: mime });
      const uploaded: any = await ai.files.upload({ file });

      log(`[${rid}] upload result keys=`, Object.keys(uploaded || {}));
      log(`[${rid}] upload.file keys=`, Object.keys(uploaded?.file || {}));

      const uploadedFile = uploaded?.file || uploaded;
      let fileUri: string | undefined = uploadedFile?.uri || uploadedFile?.name;
      if (fileUri && fileUri.startsWith('http')) {
        const m = fileUri.match(/\/(files\/[A-Za-z0-9\-_]+)/);
        if (m) fileUri = m[1];
      }
      info(`[${rid}] uploaded: fileUri(normalized)=${fileUri || 'n/a'}`);

      try {
        assert(fileUri, 'Failed to get fileUri from files.upload');
        info(`[${rid}] trying B: image={fileData:{fileUri,mimeType}}`);
        operation = await ai.models.generateVideos({
          model: 'veo-3.1-generate-preview',
          prompt:
            prompt ||
            'Add smooth, natural and fluid animation. Keep it realistic and cinematic.',
          image: { fileData: { fileUri, mimeType: mime } } as any,
          ...(config ? { config } : {}),
        });
        info(`[${rid}] B accepted, op.name=${operation?.name || 'n/a'}`);
      } catch (eB) {
        warn(`[${rid}] B failed ->`, (eB as any)?.message || eB);
        try {
          info(`[${rid}] trying C: image={file}`);
          operation = await ai.models.generateVideos({
            model: 'veo-3.1-generate-preview',
            prompt:
              prompt ||
              'Add smooth, natural and fluid animation. Keep it realistic and cinematic.',
            image: { file: uploadedFile } as any,
            ...(config ? { config } : {}),
          });
          info(`[${rid}] C accepted, op.name=${operation?.name || 'n/a'}`);
        } catch (eC) {
          warn(`[${rid}] C failed ->`, (eC as any)?.message || eC);
        }
      }
    }

    assert(
      operation,
      'All input variants for `image` were rejected by the API',
    );

    // 202 si es async
    if (!wait) {
      res.status(202).json({
        ok: true,
        status: 'queued',
        note: callback_url
          ? 'Will callback on completion'
          : 'No callback_url; set wait=true to wait for result',
      });
    }

    // 3) Poll LRO
    const t0 = Date.now();
    const maxMs = 30 * 60 * 1000;
    while (!operation.done) {
      if (Date.now() - t0 > maxMs) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 8000));
      operation = await ai.operations.getVideosOperation({ operation });
      log(`[${rid}] polling... done=${!!operation.done}`);
    }
    if (operation.error) throw new Error(JSON.stringify(operation.error));
    info(`[${rid}] operation DONE`);

    const resp = operation.response;
    const gen = resp?.generatedVideos?.[0];
    assert(gen && gen.video, 'No generated video in response');

    // 4) Descargar MP4 (SDK con verificación + URL directa con API-KEY + fallback REST con retry)
    const tmpFile = join(
      tmpdir(),
      `veo-${Date.now()}-${crypto.randomUUID()}.mp4`,
    );
    info(`[${rid}] downloading to tmp: ${tmpFile}`);
    try {
      info(`[${rid}] gen.video shape = ${JSON.stringify(gen.video)}`);
    } catch {}

    let videoBuf: Buffer | null = null;
    let lastDownloadErr: unknown = null;

    // VAR 1: objeto video tal cual (SDK)
    try {
      await ai.files.download({
        file: gen.video as any,
        downloadPath: tmpFile,
      });
      const candidate = await fs.readFile(tmpFile);
      info(`[${rid}] SDK v1 size=${candidate.length}`);
      if (candidate.length > 100 * 1024 && looksLikeMp4(candidate)) {
        videoBuf = candidate;
      } else {
        warn(`[${rid}] SDK v1 no parece MP4 (size/firma)`);
      }
    } catch (e1) {
      lastDownloadErr = e1;
      warn(`[${rid}] SDK v1 failed ->`, (e1 as any)?.message || e1);
    }

    // VAR 2: URL ABSOLUTA DIRECTA con API-KEY (sin SDK)
    if (!videoBuf) {
      const absUrl: string | undefined = (gen.video as any)?.uri;
      if (absUrl && absUrl.startsWith('http')) {
        info(`[${rid}] direct URL download (with API key): ${absUrl}`);
        try {
          const r = await fetch(absUrl, {
            headers: { 'x-goog-api-key': GOOGLE_API_KEY },
          });
          if (!r.ok) throw new Error(`direct fetch ${r.status}`);
          const ab = await r.arrayBuffer();
          const candidate = Buffer.from(ab);
          info(`[${rid}] direct URL size=${candidate.length}`);
          if (candidate.length > 100 * 1024 && looksLikeMp4(candidate)) {
            videoBuf = candidate;
          } else {
            warn(`[${rid}] direct URL no parece MP4`);
          }
        } catch (e3) {
          lastDownloadErr = e3;
          warn(`[${rid}] direct URL failed ->`, (e3 as any)?.message || e3);
        }
      }
    }

    // VAR 3: ref normalizada files/<id> (SDK)
    if (!videoBuf) {
      let ref: string | undefined =
        (gen.video as any)?.uri ||
        (gen.video as any)?.name ||
        (gen.video as any);
      if (ref && typeof ref === 'string' && ref.startsWith('http')) {
        const m = ref.match(/\/(files\/[A-Za-z0-9\-_]+)/);
        if (m) ref = m[1];
      }
      if (ref && ref.startsWith('files/')) {
        info(`[${rid}] SDK v2 using ref=${ref}`);
        try {
          await ai.files.download({ file: ref as any, downloadPath: tmpFile });
          const candidate = await fs.readFile(tmpFile);
          info(`[${rid}] SDK v2 size=${candidate.length}`);
          if (candidate.length > 100 * 1024 && looksLikeMp4(candidate)) {
            videoBuf = candidate;
          } else {
            warn(`[${rid}] SDK v2 no parece MP4`);
          }
        } catch (e2) {
          lastDownloadErr = e2;
          warn(`[${rid}] SDK v2 failed ->`, (e2 as any)?.message || e2);
        }
      }
    }

    // VAR 4: REST files.get -> downloadUri (retry/backoff por 404)
    if (!videoBuf) {
      let ref: string | undefined =
        (gen.video as any)?.uri ||
        (gen.video as any)?.name ||
        (gen.video as any);
      if (ref && ref.startsWith('http')) {
        const m = ref.match(/\/(files\/[A-Za-z0-9\-_]+)/);
        if (m) ref = m[1];
      }
      assert(
        ref && ref.startsWith('files/'),
        'Cannot resolve files/<id> for download fallback',
      );

      const maxTries = 5;
      let metaJson: any | null = null;
      for (let i = 1; i <= maxTries; i++) {
        info(`[${rid}] REST files.get try ${i}/${maxTries} for ${ref}`);
        const metaResp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/${encodeURIComponent(
            ref,
          )}`,
          { headers: { 'x-goog-api-key': GOOGLE_API_KEY } },
        );
        if (metaResp.ok) {
          metaJson = await metaResp.json();
          break;
        }
        const text = await metaResp.text();
        warn(`[${rid}] files.get ${metaResp.status}: ${text}`);
        if (metaResp.status === 404 && i < maxTries) {
          await sleep(1500 * i); // backoff
          continue;
        }
        throw new Error(`files.get failed: ${metaResp.status} ${text}`);
      }
      const downloadUri: string | undefined = metaJson?.downloadUri;
      assert(downloadUri, 'files.get missing downloadUri');

      const binResp = await fetch(downloadUri, {
        headers: { 'x-goog-api-key': GOOGLE_API_KEY },
      });
      if (!binResp.ok) {
        throw new Error(
          `files.downloadUri fetch failed: ${
            binResp.status
          } ${await binResp.text()}`,
        );
      }
      const ab = await binResp.arrayBuffer();
      const candidate = Buffer.from(ab);
      info(`[${rid}] REST size=${candidate.length}`);
      if (!(candidate.length > 100 * 1024 && looksLikeMp4(candidate))) {
        const head = candidate.slice(0, 64).toString('hex');
        throw new Error(
          `Downloaded content is not MP4 (size=${candidate.length}, head=${head})`,
        );
      }
      videoBuf = candidate;
    }

    assert(
      videoBuf,
      `Download failed: ${(lastDownloadErr as any)?.message || 'unknown'}`,
    );

    // 5) Subir a S3 (opcional)
    let stored: { location: 's3' | 'buffer'; key?: string } = {
      location: 'buffer',
    };
    if (s3 && BUCKET) {
      const key = `${
        s3_key_prefix ? s3_key_prefix.replace(/\/+$/, '') + '/' : ''
      }${Date.now()}-${crypto.randomUUID()}.mp4`;
      info(
        `[${rid}] uploading to S3 s3://${BUCKET}/${key} (bytes=${videoBuf.length})`,
      );
      await s3.send(
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: key,
          Body: videoBuf,
          ContentType: 'video/mp4',
        }),
      );
      stored = { location: 's3', key };
    }

    // 6) callback o respuesta
    const payload = {
      ok: true,
      model: 'veo-3.1-generate-preview',
      prompt: prompt ?? null,
      config: config ?? null,
      result:
        stored.location === 's3'
          ? { storage: 's3', bucket: BUCKET, key: stored.key }
          : { storage: 'buffer', size: videoBuf.length },
      operationName: operation?.name ?? null,
      ...(callback_extra ? { callback_extra } : {}),
    };

    if (callback_url) {
      info(`[${rid}] sending callback -> ${callback_url}`);
      const bodyStr = JSON.stringify(payload);
      await fetch(callback_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(callback_token
            ? { Authorization: `Bearer ${callback_token}` }
            : {}),
          ...(CALLBACK_HMAC_SECRET
            ? { 'X-Signature': hmacSignature(bodyStr) }
            : {}),
        },
        body: bodyStr,
      });
    }

    if (wait) {
      info(`[${rid}] done (sync)`);
      return res.status(200).json(payload);
    }
    info(`[${rid}] done (async)`);
  } catch (e: any) {
    errlog(`[${rid}] ERROR ->`, e?.message || e);
    if (!res.headersSent)
      return res
        .status(400)
        .json({ ok: false, error: e?.message || String(e) });

    // si ya enviamos 202 y falla, intenta callback de error
    try {
      const { callback_url, callback_token } = (req.body ??
        {}) as GenerateRequest;
      if (callback_url) {
        const body = { ok: false, error: e?.message || String(e) };
        const bodyStr = JSON.stringify(body);
        await fetch(callback_url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(callback_token
              ? { Authorization: `Bearer ${callback_token}` }
              : {}),
            ...(CALLBACK_HMAC_SECRET
              ? { 'X-Signature': hmacSignature(bodyStr) }
              : {}),
          },
          body: bodyStr,
        });
      }
    } catch {
      /* ignore */
    }
  }
});

app.listen(PORT, () => console.log(`video worker up on :${PORT}`));
