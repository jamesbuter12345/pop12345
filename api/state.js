import * as blobSdk from '@vercel/blob';

const { put, list } = blobSdk;
const BLOB_PATH = 'inbox-state.json';

function setNoCache(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function resolveBlobToken() {
  if (process.env.BLOB_READ_WRITE_TOKEN) {
    return process.env.BLOB_READ_WRITE_TOKEN;
  }
  const match = Object.entries(process.env).find(
    ([key, val]) => key.endsWith('_READ_WRITE_TOKEN') && Boolean(val)
  );
  return match ? match[1] : '';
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

export default async function handler(req, res) {
  setNoCache(res);

  const token = resolveBlobToken();
  if (!token) {
    const detectedKeys = Object.keys(process.env).filter((k) =>
      /blob|kv|redis|upstash|store|storage/i.test(k)
    );
    return res.status(200).json({ configured: false, exists: false, detectedKeys });
  }

  try {
    if (req.method === 'GET') {
      const { blobs } = await list({ prefix: BLOB_PATH, limit: 10, token });
      const blob = blobs.find((b) => b.pathname === BLOB_PATH) || blobs[0];
      if (!blob) {
        return res.status(200).json({ configured: true, exists: false });
      }

      let payload = null;

      // Try direct fetch first (works for public stores, and private with Bearer token)
      const fetchUrl = `${blob.url}${blob.url.includes('?') ? '&' : '?'}t=${Date.now()}`;
      let resp = await fetch(fetchUrl, { cache: 'no-store' });
      if (resp.status === 401 || resp.status === 403) {
        resp = await fetch(fetchUrl, {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${token}` },
        });
      }

      if (resp.ok) {
        payload = await resp.json();
      } else if (typeof blobSdk.get === 'function') {
        const result = await blobSdk.get(blob.pathname, { access: 'private', token });
        if (result?.stream) {
          const text = await readStreamToString(result.stream);
          payload = JSON.parse(text);
        }
      }

      if (!payload) {
        throw new Error(`Blob read failed (${resp.status})`);
      }

      return res.status(200).json({
        configured: true,
        exists: true,
        updatedAt: payload.updatedAt || 0,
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

      const payload = {
        emails: body.emails,
        labels: body.labels,
        rules: body.rules,
        updatedAt: Number(body.updatedAt) || Date.now(),
      };
      const serialized = JSON.stringify(payload);

      try {
        await put(BLOB_PATH, serialized, {
          access: 'public',
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: 'application/json',
          cacheControlMaxAge: 0,
          token,
        });
      } catch (err) {
        if (/private/i.test(String(err?.message || ''))) {
          await put(BLOB_PATH, serialized, {
            access: 'private',
            addRandomSuffix: false,
            allowOverwrite: true,
            contentType: 'application/json',
            cacheControlMaxAge: 0,
            token,
          });
        } else {
          throw err;
        }
      }

      return res.status(200).json({
        ok: true,
        configured: true,
        updatedAt: payload.updatedAt,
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
