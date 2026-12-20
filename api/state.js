import * as blobSdk from '@vercel/blob';

const { put, list } = blobSdk;
const BLOB_PATH = 'inbox-state.json';

function setNoCache(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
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

async function readBlobJson(blob) {
  const isPrivateUrl = String(blob.url || '').includes('.private.blob.vercel-storage.com');
  const accessOrder = isPrivateUrl ? ['private', 'public'] : ['public', 'private'];
  const errors = [];

  // 1. Presigned GET URL via OIDC-compatible control plane (/signed-token)
  if (
    isPrivateUrl &&
    typeof blobSdk.issueSignedToken === 'function' &&
    typeof blobSdk.presignUrl === 'function'
  ) {
    try {
      const validUntil = Date.now() + 60_000;
      const signedToken = await blobSdk.issueSignedToken({
        pathname: blob.pathname,
        operations: ['get'],
        validUntil,
      });
      const { presignedUrl } = await blobSdk.presignUrl(signedToken, {
        operation: 'get',
        pathname: blob.pathname,
        access: 'private',
        useCache: false,
        validUntil,
      });
      const resp = await fetch(presignedUrl, { cache: 'no-store' });
      if (resp.ok) {
        return await resp.json();
      }
      errors.push(`presigned:${resp.status}`);
    } catch (err) {
      errors.push(`presigned:${err?.message || 'err'}`);
    }
  }

  // 2. SDK get() with exact blob.url (avoids storeId host mismatch)
  if (typeof blobSdk.get === 'function') {
    for (const access of accessOrder) {
      try {
        const result = await blobSdk.get(blob.url || blob.pathname, {
          access,
          useCache: false,
        });
        if (result?.stream) {
          const text = await readStreamToString(result.stream);
          return JSON.parse(text);
        }
      } catch (err) {
        errors.push(`get(${access}):${err?.message || 'err'}`);
      }
    }
  }

  // 3. Direct fetch (public stores)
  try {
    const fetchUrl = `${blob.url}${blob.url.includes('?') ? '&' : '?'}t=${Date.now()}`;
    const resp = await fetch(fetchUrl, { cache: 'no-store' });
    if (resp.ok) {
      return await resp.json();
    }
    errors.push(`direct:${resp.status}`);
  } catch (err) {
    errors.push(`direct:${err?.message || 'err'}`);
  }

  throw new Error(`Unable to read blob (${errors.join(' | ')})`);
}

export default async function handler(req, res) {
  setNoCache(res);

  if (!isBlobConfigured()) {
    return res.status(200).json({ configured: false, exists: false });
  }

  try {
    if (req.method === 'GET') {
      const { blobs } = await list({ prefix: BLOB_PATH, limit: 10 });
      const blob = blobs.find((b) => b.pathname === BLOB_PATH) || blobs[0];
      if (!blob) {
        return res.status(200).json({ configured: true, exists: false });
      }

      const payload = await readBlobJson(blob);
      return res.status(200).json({
        configured: true,
        exists: true,
        updatedAt: Number(payload.updatedAt) || new Date(blob.uploadedAt).getTime() || Date.now(),
        etag: blob.etag || '',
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

      // Use authoritative server timestamp to eliminate cross-device clock skew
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
        if (/public/i.test(String(err?.message || ''))) {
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
        updatedAt,
      });
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[api/state]', err);
    return res.status(500).json({
      error: err?.message || 'Cloud storage error',
    });
  }
}
