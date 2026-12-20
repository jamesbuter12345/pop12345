import * as blobSdk from '@vercel/blob';

const { put } = blobSdk;
const BLOB_PATH = 'inbox-state.json';
const REDIS_KEY = 'gmail_inbox_state_v1';

function setNoCache(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function getRedisConfig() {
  const url =
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    Object.entries(process.env).find(([k, v]) => k.endsWith('_REST_API_URL') && v)?.[1] ||
    '';
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    Object.entries(process.env).find(([k, v]) => k.endsWith('_REST_API_TOKEN') && v)?.[1] ||
    '';
  if (url && token) return { url: url.replace(/\/+$/, ''), token };
  return null;
}

function isBlobConfigured() {
  if (process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN) return true;
  return Object.entries(process.env).some(
    ([key, val]) => (key.endsWith('_READ_WRITE_TOKEN') || key.endsWith('_STORE_ID')) && Boolean(val)
  );
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) return JSON.parse(req.body);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function readStreamToString(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let result = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    result += decoder.decode(value, { stream: true });
  }
  result += decoder.decode();
  return result;
}

async function redisCommand(cfg, commandArray) {
  const resp = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commandArray),
    cache: 'no-store',
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error(`Redis error (${resp.status}): ${txt.slice(0, 120)}`);
  }
  const data = await resp.json();
  if (data.error) throw new Error(`Redis error: ${data.error}`);
  return data.result;
}

async function readBlobDirect() {
  const errors = [];

  // 1. Direct private/public get() by known pathname (avoids costly list() Class A ops!)
  if (typeof blobSdk.get === 'function') {
    for (const access of ['private', 'public']) {
      try {
        const result = await blobSdk.get(BLOB_PATH, { access, useCache: false });
        if (result === null) {
          return { exists: false };
        }
        if (result?.stream) {
          const text = await readStreamToString(result.stream);
          return {
            exists: true,
            etag: result.blob?.etag || '',
            payload: JSON.parse(text),
          };
        }
      } catch (err) {
        const msg = String(err?.message || 'err');
        if (/suspended/i.test(msg)) {
          const e = new Error(msg);
          e.suspended = true;
          throw e;
        }
        errors.push(`get(${access}):${msg}`);
      }
    }
  }

  // 2. Presigned GET fallback for OIDC private stores
  if (
    typeof blobSdk.issueSignedToken === 'function' &&
    typeof blobSdk.presignUrl === 'function'
  ) {
    try {
      const validUntil = Date.now() + 60_000;
      const signedToken = await blobSdk.issueSignedToken({
        pathname: BLOB_PATH,
        operations: ['get'],
        validUntil,
      });
      const { presignedUrl } = await blobSdk.presignUrl(signedToken, {
        operation: 'get',
        pathname: BLOB_PATH,
        access: 'private',
        useCache: false,
        validUntil,
      });
      const resp = await fetch(presignedUrl, { cache: 'no-store' });
      if (resp.status === 404) return { exists: false };
      if (resp.ok) {
        return {
          exists: true,
          etag: resp.headers.get('etag') || '',
          payload: await resp.json(),
        };
      }
      errors.push(`presigned:${resp.status}`);
    } catch (err) {
      const msg = String(err?.message || 'err');
      if (/suspended/i.test(msg)) {
        const e = new Error(msg);
        e.suspended = true;
        throw e;
      }
      errors.push(`presigned:${msg}`);
    }
  }

  throw new Error(`Unable to read blob (${errors.join(' | ')})`);
}

export default async function handler(req, res) {
  setNoCache(res);

  const redisCfg = getRedisConfig();
  const blobOk = isBlobConfigured();

  if (!redisCfg && !blobOk) {
    return res.status(200).json({ configured: false, exists: false, provider: 'none' });
  }

  try {
    // ================= UPSTASH REDIS / VERCEL KV (PREFERRED — 500K FREE OPS/MO) =================
    if (redisCfg) {
      if (req.method === 'GET') {
        const raw = await redisCommand(redisCfg, ['GET', REDIS_KEY]);
        if (!raw) {
          return res.status(200).json({ configured: true, exists: false, provider: 'redis' });
        }
        const payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return res.status(200).json({
          configured: true,
          exists: true,
          provider: 'redis',
          updatedAt: Number(payload.updatedAt) || Date.now(),
          etag: String(payload.updatedAt || ''),
          state: {
            emails: payload.emails,
            labels: payload.labels,
            rules: payload.rules,
          },
        });
      }

      if (req.method === 'POST') {
        const body = await readBody(req);
        if (!Array.isArray(body.emails) || !Array.isArray(body.labels) || !Array.isArray(body.rules)) {
          return res.status(400).json({ error: 'Invalid inbox state payload' });
        }
        const updatedAt = Date.now();
        const payload = {
          emails: body.emails,
          labels: body.labels,
          rules: body.rules,
          updatedAt,
        };
        await redisCommand(redisCfg, ['SET', REDIS_KEY, JSON.stringify(payload)]);
        return res.status(200).json({
          ok: true,
          configured: true,
          provider: 'redis',
          updatedAt,
        });
      }

      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    // ================= VERCEL BLOB FALLBACK (NO list() CALLS) =================
    if (req.method === 'GET') {
      const readRes = await readBlobDirect();
      if (!readRes.exists) {
        return res.status(200).json({ configured: true, exists: false, provider: 'blob' });
      }
      const payload = readRes.payload;
      return res.status(200).json({
        configured: true,
        exists: true,
        provider: 'blob',
        updatedAt: Number(payload.updatedAt) || Date.now(),
        etag: readRes.etag || '',
        state: {
          emails: payload.emails,
          labels: payload.labels,
          rules: payload.rules,
        },
      });
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      if (!Array.isArray(body.emails) || !Array.isArray(body.labels) || !Array.isArray(body.rules)) {
        return res.status(400).json({ error: 'Invalid inbox state payload' });
      }

      const updatedAt = Date.now();
      const payload = {
        emails: body.emails,
        labels: body.labels,
        rules: body.rules,
        updatedAt,
      };
      const serialized = JSON.stringify(payload);

      try {
        await put(BLOB_PATH, serialized, {
          access: 'private',
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: 'application/json',
          cacheControlMaxAge: 0,
        });
      } catch (err) {
        const msg = String(err?.message || '');
        if (/suspended/i.test(msg)) {
          const e = new Error(msg);
          e.suspended = true;
          throw e;
        }
        if (/public/i.test(msg)) {
          await put(BLOB_PATH, serialized, {
            access: 'public',
            addRandomSuffix: false,
            allowOverwrite: true,
            contentType: 'application/json',
            cacheControlMaxAge: 0,
          });
        } else {
          throw err;
        }
      }

      return res.status(200).json({
        ok: true,
        configured: true,
        provider: 'blob',
        updatedAt,
      });
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[api/state]', err);
    const isSuspended = Boolean(err?.suspended) || /suspended/i.test(String(err?.message || ''));
    return res.status(isSuspended ? 503 : 500).json({
      configured: true,
      suspended: isSuspended,
      error: isSuspended
        ? 'Vercel Blob store is suspended (free quota reached). Connect free Upstash Redis in Vercel Storage.'
        : err?.message || 'Cloud storage error',
    });
  }
}
