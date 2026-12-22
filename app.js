import { ACCOUNT_PROFILE, DEFAULT_EMAILS, DEFAULT_LABELS, DEFAULT_RULES, WEEKLY_VOLUME } from './data.js?v=20261220q';

const STORAGE_KEY = 'gmail_android_studio_v3';

// Conditional Popover polyfill (Modern Web Guidance)
if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
  import('https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js').catch(() => {});
}

function getEmailTimestamp(email) {
  if (!email) return 0;
  if (email.isoDate) {
    const dParts = String(email.isoDate).trim().split('-').map(Number);
    if (dParts.length === 3 && dParts.every((n) => Number.isFinite(n))) {
      const [y, m, d] = dParts;
      let hh = 0;
      let mm = 0;
      let ss = 0;
      if (email.isoTime) {
        const tParts = String(email.isoTime).trim().split(':').map(Number);
        if (Number.isFinite(tParts[0])) hh = tParts[0];
        if (Number.isFinite(tParts[1])) mm = tParts[1];
        if (Number.isFinite(tParts[2])) ss = tParts[2];
      }
      return Date.UTC(y, m - 1, d, hh, mm, ss);
    }
  }
  if (email.dateFull) {
    const ms = Date.parse(email.dateFull);
    if (Number.isFinite(ms)) return ms;
  }
  const idMatch = String(email.id || '').match(/^em-(\d{10,})$/);
  if (idMatch) return Number(idMatch[1]);
  return 0;
}

function sortEmailsNewestFirst(emails) {
  if (!Array.isArray(emails)) return emails;
  emails.sort((a, b) => {
    const diff = getEmailTimestamp(b) - getEmailTimestamp(a);
    if (diff !== 0) return diff;
    const idA = Number(String(a?.id || '').match(/(\d+)/)?.[1] || 0);
    const idB = Number(String(b?.id || '').match(/(\d+)/)?.[1] || 0);
    return idB - idA;
  });
  return emails;
}

// ================= STATE =================
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.emails) && Array.isArray(parsed.labels) && Array.isArray(parsed.rules)) {
        sortEmailsNewestFirst(parsed.emails);
        return parsed;
      }
    }
  } catch {
    // ignore storage parse errors
  }
  const emails = structuredClone(DEFAULT_EMAILS);
  sortEmailsNewestFirst(emails);
  return {
    emails,
    labels: structuredClone(DEFAULT_LABELS),
    rules: structuredClone(DEFAULT_RULES),
  };
}

let data = loadState();

const ui = {
  studioView: 'split', // 'split' | 'phone'
  phoneScreen: 'gmail', // 'home' | 'gmail' | 'novax'
  novaxStep: 'splash', // 'splash' | 'home' | 'welcome' | 'login' | 'passkey' | 'password' | 'signedin'
  novaxEmail: '',
  phoneFolder: 'inbox', // inbox, starred, snoozed, sent, drafts, all, spam, trash
  phoneCategory: 'primary', // primary, promotions, social, updates (when folder === 'inbox')
  phoneLabelId: null,
  phoneSearch: '',
  phoneOpenEmailId: null,
  phoneDetailInfoOpenForId: null,
  phoneDetailSecOpenForId: null,
  phoneDrawerOpen: false,
  phoneAccountOpen: false,
  wallpaperIdx: 0,
  dashSearch: '',
  dashFolderFilter: 'all',
  dashStatusFilter: 'all',
};

const WALLPAPERS = ['pixel-blue', 'emerald-bloom', 'sunset-coral', 'midnight-amoled'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function persistLocalOnly() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // ignore storage quota errors
  }
}

let lastSyncedAt = 0;
let lastSyncedEtag = '';
let cloudAvailable = null; // null = unknown, true = connected, false = unavailable
let pushTimer = null;
let pendingCloudPush = false;
let pushInFlight = false;
let pushQueued = false;

function updateSyncBadge(text, state = 'ok') {
  const el = document.getElementById('dash-sync-pill');
  if (!el) return;
  el.textContent = text;
  if (state === 'syncing') {
    el.style.background = '#e8f0fe';
    el.style.color = '#174ea6';
  } else if (state === 'error') {
    el.style.background = '#fce8e6';
    el.style.color = '#b3261e';
  } else if (state === 'local') {
    el.style.background = '#f1f3f4';
    el.style.color = '#5f6368';
  } else {
    el.style.background = '#e6f4ea';
    el.style.color = '#137333';
  }
}

async function pushStateToCloud(timestamp) {
  if (cloudAvailable === false) {
    pendingCloudPush = false;
    return;
  }
  if (pushInFlight) {
    pushQueued = true;
    return;
  }
  pushInFlight = true;
  pendingCloudPush = true;
  updateSyncBadge('Syncing to cloud…', 'syncing');
  try {
    const res = await fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        emails: data.emails,
        labels: data.labels,
        rules: data.rules,
        updatedAt: timestamp,
      }),
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      if (errBody.suspended) {
        cloudAvailable = false;
        updateSyncBadge('Storage Quota Full — Add Redis', 'error');
        showToast('Vercel Blob store is suspended. Connect free Upstash Redis in Vercel Storage.');
      } else if (res.status === 404 || res.status === 405) {
        cloudAvailable = false;
        updateSyncBadge('Local Mode', 'local');
      } else {
        updateSyncBadge('Cloud Sync Error', 'error');
      }
      return;
    }
    const json = await res.json();
    if (json.configured === false) {
      cloudAvailable = false;
      updateSyncBadge('Local Mode', 'local');
      return;
    }
    cloudAvailable = true;
    lastSyncedAt = Number(json.updatedAt) || timestamp;
    updateSyncBadge('Cloud Synced ✓', 'ok');
  } catch {
    updateSyncBadge('Offline (Local)', 'error');
  } finally {
    pushInFlight = false;
    if (pushQueued) {
      pushQueued = false;
      pushStateToCloud(Date.now());
    } else {
      pendingCloudPush = false;
    }
  }
}

async function pullStateFromCloud({ isInitial = false } = {}) {
  if (pendingCloudPush || pushInFlight || cloudAvailable === false) return;
  try {
    const res = await fetch(`/api/state?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      if (errBody.suspended) {
        cloudAvailable = false;
        updateSyncBadge('Storage Quota Full — Add Redis', 'error');
      } else if (isInitial && (res.status === 404 || res.status === 405)) {
        cloudAvailable = false;
        updateSyncBadge('Local Mode', 'local');
      } else if (res.status >= 500) {
        updateSyncBadge('Cloud Sync Error', 'error');
      }
      return;
    }
    const json = await res.json();
    if (!json.configured) {
      cloudAvailable = false;
      updateSyncBadge('Local Mode', 'local');
      return;
    }

    cloudAvailable = true;
    updateSyncBadge('Cloud Synced ✓', 'ok');

    if (
      json.exists &&
      json.state &&
      Array.isArray(json.state.emails) &&
      Array.isArray(json.state.labels) &&
      Array.isArray(json.state.rules)
    ) {
      const remoteTs = Number(json.updatedAt) || 1;
      const remoteEtag = String(json.etag || '');
      const hasChanged =
        isInitial ||
        remoteTs !== lastSyncedAt ||
        (remoteEtag && remoteEtag !== lastSyncedEtag);
      if (hasChanged && !pendingCloudPush && !pushInFlight) {
        sortEmailsNewestFirst(json.state.emails);
        data = json.state;
        lastSyncedAt = remoteTs;
        if (remoteEtag) lastSyncedEtag = remoteEtag;
        persistLocalOnly();
        renderAll();
      }
    } else if (isInitial && !json.exists && $('#view-dashboard')) {
      // Seed cloud automatically with any emails already saved in this dashboard browser
      pushStateToCloud(Date.now());
    }
  } catch {
    if (isInitial) {
      updateSyncBadge('Local Mode', 'local');
    }
  }
}

function persist() {
  const now = Date.now();
  persistLocalOnly();

  if (cloudAvailable === false) return;
  pendingCloudPush = true;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushStateToCloud(now);
  }, 60);
}

// ================= HELPERS =================
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getInitials(name) {
  const parts = String(name || '?').replace(/^To:\s*/i, '').trim().split(/\s+/);
  return (parts[0]?.[0] || '?').toUpperCase() + (parts[1]?.[0] || '').toUpperCase();
}

function isOwnAccountEmail(email) {
  return (
    email.folder === 'sent' ||
    String(email.senderEmail || '').toLowerCase() === ACCOUNT_PROFILE.email.toLowerCase() ||
    String(email.sender || '').toLowerCase() === ACCOUNT_PROFILE.name.toLowerCase()
  );
}

let toastTimer = null;
function showToast(message) {
  const el = $('#status-live');
  if (!el) return;
  el.textContent = message;
  el.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('visible');
  }, 3200);
}

function getLabelById(id) {
  return data.labels.find((l) => l.id === id);
}

// ================= HTML SANITIZATION & RENDERING =================
const EMAIL_HTML_ELEMENTS = [
  'div', 'span', 'p', 'br', 'hr', 'font',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'small', 'mark', 'sub', 'sup',
  'a', 'img', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'section', 'header', 'footer', 'article', 'figure', 'figcaption', 'center',
];

const EMAIL_HTML_ATTRIBUTES = [
  'style', 'class', 'id', 'dir', 'href', 'src', 'alt', 'title', 'color', 'size', 'face',
  'width', 'height', 'align', 'valign', 'bgcolor', 'background', 'border',
  'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'hspace', 'vspace', 'target', 'rel',
];

const SAMPLE_HTML_EMAIL = `<div style="font-family: Arial, sans-serif; border: 1px solid #e1e3e1; border-radius: 12px; overflow: hidden;">
  <div style="background: #0b57d0; color: #ffffff; padding: 14px 16px;">
    <h2 style="margin: 0; font-size: 16px;">Monthly Summary Report</h2>
  </div>
  <div style="padding: 14px 16px; color: #202124; font-size: 13px;">
    <p style="margin-top: 0;">Hi <strong>Animesh</strong>,</p>
    <p>Here is a quick overview of your workspace activity:</p>
    <table width="100%" cellpadding="6" cellspacing="0" style="border: 1px solid #eceff1; border-radius: 8px; margin: 10px 0;">
      <tr style="background: #f6f8fc;">
        <th align="left">Metric</th>
        <th align="right">Status</th>
      </tr>
      <tr>
        <td>Tasks Completed</td>
        <td align="right"><strong style="color: #188038;">24 / 26</strong></td>
      </tr>
      <tr style="background: #fafcff;">
        <td>Response SLA</td>
        <td align="right"><strong>98.4%</strong></td>
      </tr>
    </table>
    <a href="https://example.com" style="display: inline-block; padding: 8px 14px; background: #0b57d0; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600;">View Full Report</a>
  </div>
</div>`;

let domPurifyPromise = null;
function loadDOMPurify() {
  domPurifyPromise ??= import('https://esm.sh/dompurify@3.2.4')
    .then((mod) => mod.default ?? mod)
    .catch(() => null);
  return domPurifyPromise;
}

function htmlToPlainText(rawHtml) {
  const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  doc.querySelectorAll('script, style, noscript, title').forEach((el) => el.remove());
  doc.querySelectorAll('p, div, br, li, h1, h2, h3, h4, h5, h6, tr, blockquote').forEach((el) => {
    el.insertAdjacentText('afterend', ' ');
  });
  return (doc.body?.textContent || '').replace(/\s+/g, ' ').trim();
}

function makeSnippet(body, bodyFormat) {
  const plain = bodyFormat === 'html' ? htmlToPlainText(body) : String(body || '').replace(/\s+/g, ' ').trim();
  return plain.slice(0, 120);
}

function fallbackSanitizeToFragment(rawHtml) {
  const allowedTags = new Set(EMAIL_HTML_ELEMENTS);
  const allowedAttrs = new Set(EMAIL_HTML_ATTRIBUTES);
  const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  const frag = document.createDocumentFragment();

  function cleanNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent || '');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const tag = node.tagName.toLowerCase();
    if (!allowedTags.has(tag)) return null;
    const out = document.createElement(tag);
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      if (!allowedAttrs.has(name)) continue;
      if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(attr.value)) continue;
      out.setAttribute(name, attr.value);
    }
    for (const child of Array.from(node.childNodes)) {
      const cleaned = cleanNode(child);
      if (cleaned) out.appendChild(cleaned);
    }
    return out;
  }

  for (const child of Array.from(doc.body?.childNodes || [])) {
    const cleaned = cleanNode(child);
    if (cleaned) frag.appendChild(cleaned);
  }
  return frag;
}

async function setSafeHtmlIntoElement(el, rawHtml) {
  if (!el) return;
  if ('setHTML' in Element.prototype) {
    el.setHTML(String(rawHtml || ''), {
      sanitizer: { elements: EMAIL_HTML_ELEMENTS, attributes: EMAIL_HTML_ATTRIBUTES },
    });
  } else {
    const DOMPurify = await loadDOMPurify();
    if (DOMPurify) {
      el.innerHTML = DOMPurify.sanitize(String(rawHtml || ''), {
        ALLOWED_TAGS: [...EMAIL_HTML_ELEMENTS, '#text'],
        ALLOWED_ATTR: EMAIL_HTML_ATTRIBUTES,
        ALLOW_ARIA_ATTR: false,
        ALLOW_DATA_ATTR: false,
        KEEP_CONTENT: false,
      });
    } else {
      el.innerHTML = '';
      el.appendChild(fallbackSanitizeToFragment(rawHtml));
    }
  }
}

function sanitizeEmailCss(cssText) {
  return String(cssText || '')
    .replace(/@import[^;]+;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/behavior\s*:[^;]+;?/gi, '')
    .replace(/-moz-binding\s*:[^;]+;?/gi, '')
    .replace(/url\s*\(\s*['"]?\s*javascript:[^)]*\)/gi, '')
    .replace(/(^|[},\s])(?:html|body)(?=[\s{.:#\[,>])/gi, '$1.email-body-root');
}

function extractEmailHtmlParts(rawHtml) {
  const input = String(rawHtml || '');
  const doc = new DOMParser().parseFromString(input, 'text/html');
  const styles = Array.from(doc.querySelectorAll('style'))
    .map((s) => sanitizeEmailCss(s.textContent || ''))
    .filter(Boolean)
    .join('\n');

  const bodyBg = doc.body?.getAttribute('bgcolor') || '';
  const bodyStyle = doc.body?.getAttribute('style') || '';
  doc.querySelectorAll('style, script, link, meta, title').forEach((el) => el.remove());

  return {
    styles,
    bodyBg,
    bodyStyle,
    bodyHtml: doc.body ? doc.body.innerHTML : input,
  };
}

async function renderSafeHtmlInShadow(hostEl, rawHtml) {
  if (!hostEl) return;
  if (hostEl._fitObserver) {
    hostEl._fitObserver.disconnect();
    hostEl._fitObserver = null;
  }

  const shadow = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
  shadow.innerHTML = '';
  hostEl.classList.toggle('hide-cursor', Boolean(hostEl.closest('.android-device.hide-cursor')));

  const { styles, bodyBg, bodyStyle, bodyHtml } = extractEmailHtmlParts(rawHtml);

  const baseStyle = document.createElement('style');
  baseStyle.textContent = `
    :host {
      display: block;
      width: 100%;
      max-width: 100%;
      overflow: hidden;
    }
    :host(.hide-cursor),
    :host(.hide-cursor) * {
      cursor: none !important;
    }
    .email-viewport {
      width: 100%;
      overflow: hidden;
      position: relative;
    }
    .email-body-root {
      width: 100%;
      box-sizing: border-box;
      font-family: "Inter", "Roboto", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 15px;
      line-height: 1.55;
      color: #202124;
      overflow-wrap: break-word;
      transform-origin: top left;
    }
    .email-body-root img:not([width]) {
      max-width: 100%;
      height: auto;
    }
    .email-body-root a {
      color: #0b57d0;
    }
    .email-body-root pre {
      overflow-x: auto;
      background: #f6f8fc;
      padding: 8px 10px;
      border-radius: 8px;
      font-size: 11.5px;
    }
  `;

  const emailStyleEl = document.createElement('style');
  emailStyleEl.textContent = styles;

  const viewport = document.createElement('div');
  viewport.className = 'email-viewport';

  const root = document.createElement('div');
  root.className = 'email-body-root';
  if (bodyBg) root.style.backgroundColor = bodyBg;
  if (bodyStyle) root.style.cssText += ';' + bodyStyle;

  viewport.appendChild(root);
  shadow.append(baseStyle, emailStyleEl, viewport);

  await setSafeHtmlIntoElement(root, bodyHtml);

  root.querySelectorAll('a[href]').forEach((a) => {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
  });

  // Auto-fit scaling: keeps fluid emails 1:1 and smoothly scales wide 600px HTML emails to exact phone screen width
  const fitToScreen = () => {
    const availW = hostEl.clientWidth || viewport.clientWidth;
    if (!availW || availW < 40) return;

    root.style.transform = 'none';
    root.style.width = '100%';
    viewport.style.height = 'auto';

    // Detect if email uses a fixed desktop layout width (e.g., 600px table/div/img)
    let explicitDesktopW = 0;
    root.querySelectorAll('table[width], td[width], img[width], div[style], table[style]').forEach((el) => {
      const attrW = parseInt(el.getAttribute('width') || '', 10);
      if (!Number.isNaN(attrW) && !String(el.getAttribute('width')).includes('%') && attrW > explicitDesktopW) {
        explicitDesktopW = attrW;
      }
      const st = el.getAttribute('style') || '';
      const mW = st.match(/(?:^|;)\s*(?:min-width|width)\s*:\s*(\d+)px/i);
      if (mW) {
        const px = parseInt(mW[1], 10);
        if (px > explicitDesktopW) explicitDesktopW = px;
      }
    });

    // If a desktop email template explicitly targets >= 420px width, render at that target width then scale cleanly to fit phone
    const targetW = explicitDesktopW >= 420 ? Math.max(explicitDesktopW, root.scrollWidth) : root.scrollWidth;

    if (targetW > availW + 2) {
      root.style.width = `${targetW}px`;
      const finalW = Math.max(targetW, root.scrollWidth);
      if (finalW > targetW) root.style.width = `${finalW}px`;
      const scale = availW / finalW;
      root.style.transform = `scale(${scale})`;
      const scaledH = Math.ceil(root.scrollHeight * scale);
      viewport.style.height = `${Math.max(scaledH, 24)}px`;
    } else {
      root.style.width = '100%';
      root.style.transform = 'none';
      viewport.style.height = 'auto';
    }
  };

  requestAnimationFrame(() => {
    fitToScreen();
    setTimeout(fitToScreen, 60);
  });

  root.querySelectorAll('img').forEach((img) => {
    if (!img.complete) {
      img.addEventListener('load', fitToScreen, { once: true });
      img.addEventListener('error', fitToScreen, { once: true });
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(fitToScreen);
    ro.observe(hostEl);
    hostEl._fitObserver = ro;
  }
}

function plainTextToHtml(text) {
  const lines = String(text || '').split(/\n/);
  if (!lines.length) return '';
  return lines.map((line) => (line.trim() ? `<p>${esc(line)}</p>` : '<p><br></p>')).join('');
}

// ================= DATE & TIME HELPERS =================
function getTodayPlainDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getCurrentPlainTime() {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function format12HourTime(hhmm) {
  const [hRaw = '9', mRaw = '00'] = String(hhmm || '09:00').split(':');
  let h = Number(hRaw);
  const m = String(mRaw).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${ampm}`;
}

function formatListTime12h(rawTime) {
  const s = String(rawTime || '').trim();
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(s)) {
    return format12HourTime(s);
  }
  return s;
}

function formatEmailDateTime(isoDate, isoTime, customShort = '') {
  const [yStr, mStr, dStr] = String(isoDate || getTodayPlainDate()).split('-');
  const monthIdx = Math.max(0, Math.min(11, Number(mStr) - 1));
  const dayNum = Number(dStr) || 1;
  const monthName = MONTHS_SHORT[monthIdx];
  const time12 = format12HourTime(isoTime);
  const dateFull = `${monthName} ${dayNum}, ${yStr}, ${time12}`;
  const trimmed = customShort.trim();
  if (trimmed) return { time: formatListTime12h(trimmed), dateFull };
  const shortTime = isoDate === getTodayPlainDate() ? time12 : `${dayNum} ${monthName}`;
  return { time: shortTime, dateFull };
}

function parseDateFullToInputs(email) {
  if (email.isoDate && email.isoTime) {
    return { isoDate: email.isoDate, isoTime: email.isoTime };
  }
  const m = String(email.dateFull || '').match(/^([A-Za-z]{3})\s+(\d{1,2}),\s+(\d{4}),\s+(\d{1,2}):(\d{2})\s+(AM|PM)$/i);
  if (m) {
    const monIdx = MONTHS_SHORT.findIndex((x) => x.toLowerCase() === m[1].toLowerCase());
    if (monIdx !== -1) {
      const isoDate = `${m[3]}-${String(monIdx + 1).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
      let hr = Number(m[4]);
      const mer = m[6].toUpperCase();
      if (mer === 'PM' && hr !== 12) hr += 12;
      if (mer === 'AM' && hr === 12) hr = 0;
      const isoTime = `${String(hr).padStart(2, '0')}:${m[5]}`;
      return { isoDate, isoTime };
    }
  }
  return { isoDate: getTodayPlainDate(), isoTime: getCurrentPlainTime() };
}

// ================= MASTER RENDER =================
function renderAll() {
  renderStudioLayout();
  if ($('#view-dashboard')) renderDashboardView();
  if ($('#android-screen')) renderAndroidPhone();
  populateRuleLabelSelect();
}

function renderStudioLayout() {
  const shell = $('#studio-shell');
  if (!shell) return;
  shell.dataset.view = ui.studioView;
  const isSplit = ui.studioView === 'split';
  $('#tab-view-split')?.classList.toggle('active', isSplit);
  $('#tab-view-split')?.setAttribute('aria-selected', String(isSplit));
  $('#tab-view-phone')?.classList.toggle('active', !isSplit);
  $('#tab-view-phone')?.setAttribute('aria-selected', String(!isSplit));
}

// ================= DASHBOARD RENDERING =================
function renderDashboardView() {
  if (!$('#view-dashboard')) return;
  const inboxEmails = data.emails.filter((e) => e.folder === 'inbox');
  const inboxUnread = inboxEmails.filter((e) => e.unread).length;
  const starredTotal = data.emails.filter((e) => e.starred && e.folder !== 'trash' && e.folder !== 'spam').length;
  const junkTotal = data.emails.filter((e) => e.folder === 'spam' || e.folder === 'trash').length;
  const nonJunk = data.emails.filter((e) => e.folder !== 'trash' && e.folder !== 'spam');
  const handledCount = nonJunk.filter((e) => !e.unread || e.folder === 'archived').length;
  const triagePct = nonJunk.length ? Math.round((handledCount / nonJunk.length) * 100) : 100;

  $('#kpi-unread').textContent = String(inboxUnread);
  $('#kpi-unread-sub').textContent = `of ${inboxEmails.length} messages in Inbox`;
  $('#kpi-starred').textContent = String(starredTotal);
  $('#kpi-triage').textContent = `${triagePct}%`;
  $('#kpi-cleanup').textContent = String(junkTotal);

  const unreadPromos = inboxEmails.filter((e) => e.category === 'promotions' && e.unread).length;
  const readInbox = inboxEmails.filter((e) => !e.unread).length;
  const vipUnstarred = data.emails.filter((e) => e.labels.includes('vip') && !e.starred).length;
  $('#triage-promos-count').textContent = `${unreadPromos} unread promo${unreadPromos === 1 ? '' : 's'}`;
  $('#triage-read-count').textContent = `${readInbox} read in inbox`;
  $('#triage-vip-count').textContent = vipUnstarred > 0 ? `${vipUnstarred} unstarred VIP` : 'All VIPs starred';
  $('#triage-junk-count').textContent = `${junkTotal} spam & trash items`;

  // Category distribution bars
  const categories = [
    { key: 'primary', label: 'Primary', color: '#0b57d0' },
    { key: 'promotions', label: 'Promotions', color: '#188038' },
    { key: 'social', label: 'Social', color: '#1a73e8' },
    { key: 'updates', label: 'Updates', color: '#e37400' },
  ];
  const maxCat = Math.max(1, ...categories.map((c) => inboxEmails.filter((e) => e.category === c.key).length));
  $('#dash-category-bars').innerHTML = categories
    .map((c) => {
      const total = inboxEmails.filter((e) => e.category === c.key).length;
      const unread = inboxEmails.filter((e) => e.category === c.key && e.unread).length;
      const pct = Math.round((total / maxCat) * 100);
      return `
        <div class="cat-bar-row">
          <span>${c.label}</span>
          <div class="cat-bar-track">
            <div class="cat-bar-fill" style="width:${pct}%;background:${c.color}"></div>
          </div>
          <span class="cat-bar-count">${total} (${unread} new)</span>
        </div>
      `;
    })
    .join('');

  // 7-day volume chart
  const maxVol = Math.max(...WEEKLY_VOLUME.map((d) => d.received));
  $('#dash-volume-chart').innerHTML = WEEKLY_VOLUME.map((d) => {
    const recH = Math.round((d.received / maxVol) * 86);
    const arcH = Math.round((d.archived / maxVol) * 86);
    return `
      <div class="vol-day" title="${d.day}: ${d.received} received, ${d.archived} handled">
        <div class="vol-bars">
          <div class="vol-bar received" style="height:${recH}px"></div>
          <div class="vol-bar archived" style="height:${arcH}px"></div>
        </div>
        <span class="vol-label">${d.day}</span>
      </div>
    `;
  }).join('');

  // Label Manager
  $('#dash-labels-list').innerHTML = data.labels
    .map((lbl) => {
      const count = data.emails.filter((e) => e.labels.includes(lbl.id)).length;
      return `
        <div class="dash-label-chip" style="color:${esc(lbl.color)};background:${esc(lbl.bg)}">
          <button type="button" class="text-btn" style="color:inherit;padding:0" data-dash-jump-label="${esc(lbl.id)}" title="Show on Android phone">
            ${esc(lbl.name)} <span class="dash-label-count">(${count})</span>
          </button>
          <button type="button" class="chip-del-btn" data-delete-label="${esc(lbl.id)}" aria-label="Delete label ${esc(lbl.name)}" title="Delete label">&times;</button>
        </div>
      `;
    })
    .join('');

  // Rules Engine List
  $('#dash-rules-list').innerHTML = data.rules
    .map((rule) => {
      const actionLabel =
        rule.actionType === 'label'
          ? `Apply label "${getLabelById(rule.actionValue)?.name || rule.actionValue}"`
          : rule.actionType === 'star'
          ? 'Star message'
          : rule.actionType === 'markRead'
          ? 'Mark as read'
          : 'Archive message';
      return `
        <div class="rule-row">
          <div class="rule-info">
            <strong>${esc(rule.name)}</strong>
            <span class="rule-meta">If ${esc(rule.conditionType)} matches "${esc(rule.conditionValue)}" → ${esc(actionLabel)}</span>
          </div>
          <div class="rule-controls">
            <label class="switch" title="${rule.enabled ? 'Disable rule' : 'Enable rule'}">
              <input type="checkbox" data-toggle-rule="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''} aria-label="Enable rule ${esc(rule.name)}">
              <span class="switch-track"></span>
            </label>
            <button type="button" class="icon-btn tiny" data-delete-rule="${esc(rule.id)}" aria-label="Delete rule ${esc(rule.name)}" title="Delete rule">
              <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  // Emails Manager Table (always newest date & time first)
  const filteredTable = sortEmailsNewestFirst(
    data.emails.filter((e) => {
      if (ui.dashFolderFilter !== 'all' && e.folder !== ui.dashFolderFilter) return false;
      if (ui.dashStatusFilter === 'unread' && !e.unread) return false;
      if (ui.dashStatusFilter === 'read' && e.unread) return false;
      if (ui.dashStatusFilter === 'starred' && !e.starred) return false;
      if (ui.dashSearch.trim()) {
        const q = ui.dashSearch.trim().toLowerCase();
        return (
          e.sender.toLowerCase().includes(q) ||
          e.subject.toLowerCase().includes(q) ||
          e.snippet.toLowerCase().includes(q)
        );
      }
      return true;
    })
  );

  const tbody = $('#dash-messages-tbody');
  if (!filteredTable.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--text-muted)">No messages match the current filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = filteredTable
    .map((e) => {
      const labelChips = e.labels
        .map((lid) => {
          const lbl = getLabelById(lid);
          return lbl
            ? `<span class="label-pill" style="color:${esc(lbl.color)};background:${esc(lbl.bg)}">${esc(lbl.name)}</span>`
            : '';
        })
        .join(' ');
      return `
        <tr>
          <td>
            <strong>${esc(e.sender)}</strong>
            <div style="font-size:11px;color:var(--text-muted)">${esc(formatListTime12h(e.time))} • ${esc(e.category)}</div>
          </td>
          <td>
            <div style="font-weight:${e.unread ? '600' : '400'}">${esc(e.subject)}</div>
            ${labelChips ? `<div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap">${labelChips}</div>` : ''}
          </td>
          <td>
            <select class="inline-folder-select" data-move-folder="${esc(e.id)}" aria-label="Move folder for ${esc(e.subject)}">
              ${['inbox', 'archived', 'snoozed', 'sent', 'drafts', 'spam', 'trash']
                .map((f) => `<option value="${f}" ${e.folder === f ? 'selected' : ''}>${f[0].toUpperCase() + f.slice(1)}</option>`)
                .join('')}
            </select>
          </td>
          <td>
            <span class="status-badge ${e.unread ? 'unread' : 'read'}">${e.unread ? 'Unread' : 'Read'}</span>
          </td>
          <td class="align-right">
            <div class="table-action-group">
              <button type="button" class="btn btn-sm btn-tonal" data-dash-action="open" data-id="${esc(e.id)}" title="Open on Android screen">Phone</button>
              <button type="button" class="btn btn-sm btn-outline" data-dash-action="edit" data-id="${esc(e.id)}">Edit</button>
              <button type="button" class="btn btn-sm btn-outline" data-dash-action="toggleRead" data-id="${esc(e.id)}">${e.unread ? 'Read' : 'Unread'}</button>
              <button type="button" class="btn btn-sm btn-outline" data-dash-action="star" data-id="${esc(e.id)}" style="${e.starred ? 'color:#d98a00;border-color:#f4b400' : ''}">${e.starred ? '★' : '☆'}</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

// ================= LIVE 6-INCH ANDROID PHONE RENDERING =================
function updateAndroidClock() {
  if (!$('#android-status-time')) return;
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const h12 = now.getHours() % 12 || 12;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  $('#android-status-time').textContent = `${h12}:${mm}`;
  if ($('#android-clock-big')) $('#android-clock-big').textContent = `${hh}:${mm}`;
  if ($('#android-glance-date')) {
    $('#android-glance-date').textContent = `${days[now.getDay()]}, ${now.getDate()} ${MONTHS_FULL[now.getMonth()]}`;
  }
}

function getMobileFilteredEmails() {
  const q = ui.phoneSearch.trim().toLowerCase();

  return sortEmailsNewestFirst(
    data.emails.filter((email) => {
      if (ui.phoneLabelId) {
        if (email.folder === 'trash' || email.folder === 'spam') return false;
        if (!email.labels.includes(ui.phoneLabelId)) return false;
      } else if (ui.phoneFolder === 'starred') {
        if (!email.starred || email.folder === 'trash' || email.folder === 'spam') return false;
      } else if (ui.phoneFolder === 'all') {
        if (email.folder === 'trash' || email.folder === 'spam') return false;
      } else {
        if (email.folder !== ui.phoneFolder) return false;
        if (ui.phoneFolder === 'inbox' && !q) {
          if (email.category !== ui.phoneCategory) return false;
        }
      }

      if (!q) return true;
      return (
        email.sender.toLowerCase().includes(q) ||
        email.senderEmail.toLowerCase().includes(q) ||
        email.subject.toLowerCase().includes(q) ||
        email.snippet.toLowerCase().includes(q)
      );
    })
  );
}

function renderAndroidPhone() {
  const screenEl = $('#android-screen');
  if (!screenEl) return;
  updateAndroidClock();

  screenEl.dataset.wallpaper = WALLPAPERS[ui.wallpaperIdx];

  const isHome = ui.phoneScreen === 'home';
  const isGmail = ui.phoneScreen === 'gmail';
  const isNovax = ui.phoneScreen === 'novax';
  screenEl.classList.toggle('in-light-app', !isHome);
  $('#android-home-view').hidden = !isHome;
  $('#android-gmail-view').hidden = !isGmail;
  if ($('#android-novax-view')) $('#android-novax-view').hidden = !isNovax;

  $('#btn-phone-go-home')?.classList.toggle('active', isHome);
  $('#btn-phone-go-home')?.setAttribute('aria-selected', String(isHome));
  $('#btn-phone-go-gmail')?.classList.toggle('active', isGmail);
  $('#btn-phone-go-gmail')?.setAttribute('aria-selected', String(isGmail));

  const inboxEmails = data.emails.filter((e) => e.folder === 'inbox');
  const unreadInbox = inboxEmails.filter((e) => e.unread);
  const unreadCount = unreadInbox.length;

  const badgeLabel = unreadCount >= 5 ? '99+' : unreadCount > 0 ? String(unreadCount) : '';
  if ($('#android-gmail-badge')) $('#android-gmail-badge').textContent = badgeLabel;
  if ($('#m-btab-unread')) $('#m-btab-unread').textContent = badgeLabel;
  if ($('#android-status-mail')) $('#android-status-mail').hidden = false;

  // Live Notification Card on Home Screen (if present)
  const latest = unreadInbox[0] || inboxEmails[0];
  const notifCard = $('#android-notif-card');
  if (notifCard) {
    if (latest) {
      notifCard.hidden = false;
      notifCard.dataset.emailId = latest.id;
      if ($('#android-notif-time')) $('#android-notif-time').textContent = latest.time || 'now';
      if ($('#android-notif-sender')) $('#android-notif-sender').textContent = latest.sender;
      if ($('#android-notif-subject')) $('#android-notif-subject').textContent = latest.subject;
    } else {
      notifCard.hidden = true;
    }
  }

  // Account sheet storage display matches reference
  $('#m-acc-storage').textContent = '2% of 15 GB used';

  // Drawer & Account overlays
  $('#m-drawer-backdrop').hidden = !ui.phoneDrawerOpen;
  $('#m-gmail-drawer').hidden = !ui.phoneDrawerOpen;
  $('#m-account-overlay').hidden = !ui.phoneAccountOpen;

  if (ui.phoneDrawerOpen) renderMobileDrawer();

  if (isHome || isNovax) return;

  // Render Mobile Gmail App (either Detail Reader or List)
  if (ui.phoneOpenEmailId) {
    const email = data.emails.find((m) => m.id === ui.phoneOpenEmailId);
    if (!email) {
      ui.phoneOpenEmailId = null;
      ui.phoneDetailInfoOpenForId = null;
      ui.phoneDetailSecOpenForId = null;
    } else {
      renderMobileDetail(email);
      return;
    }
  } else {
    ui.phoneDetailInfoOpenForId = null;
    ui.phoneDetailSecOpenForId = null;
  }

  renderMobileList();
}

function buildMobileAvatarHtml(m) {
  if (isOwnAccountEmail(m)) {
    return `<img src="${ACCOUNT_PROFILE.avatarUrl}" alt="${esc(ACCOUNT_PROFILE.name)}" class="m-mail-avatar-img">`;
  }
  if (m.avatarType === 'cb') {
    return `<span class="m-mail-avatar cb-logo"><span class="cb-c">C</span><span class="cb-b">B</span></span>`;
  }
  const isBinance = /binance/i.test(String(m.sender || '')) || /binance/i.test(String(m.senderEmail || ''));
  const letter = m.avatarText || String(m.sender || '?').trim()[0]?.toUpperCase() || '?';
  const color = isBinance ? '#1a73e8' : (m.avatarColor || '#a857a8');
  return `<span class="m-mail-avatar" style="background:${esc(color)}">${esc(letter)}</span>`;
}

function titleCase(str) {
  return String(str || '').replace(/^\w/, (c) => c.toUpperCase());
}

function renderMobileList() {
  $('#m-gmail-list-header').hidden = false;
  $('#m-gmail-detail-header').hidden = true;
  $('#m-gmail-section-row').hidden = false;
  $('#android-gmail-list').hidden = false;
  $('#android-gmail-detail').hidden = true;
  $('#btn-m-compose').hidden = false;
  $('#m-gmail-bottom-tabs').hidden = false;

  const emails = getMobileFilteredEmails();
  let title = titleCase(ui.phoneFolder);
  if (ui.phoneLabelId) {
    title = getLabelById(ui.phoneLabelId)?.name || ui.phoneLabelId;
  } else if (ui.phoneFolder === 'inbox') {
    title = ui.phoneSearch.trim() ? 'Search results' : titleCase(ui.phoneCategory);
  }
  $('#android-gmail-subtitle').textContent = title;
  $('#android-gmail-count').textContent = `${emails.length}`;

  const listEl = $('#android-gmail-list');
  if (!emails.length) {
    listEl.innerHTML = `<div style="padding:40px 16px;text-align:center;color:#5f6368;font-size:12.5px">No emails in ${esc(title.toLowerCase())}</div>`;
    return;
  }

  listEl.innerHTML = emails
    .map((m) => {
      const avatarHtml = buildMobileAvatarHtml(m);

      const labelPills = m.labels
        .slice(0, 2)
        .map((lid) => {
          const lbl = getLabelById(lid);
          return lbl
            ? `<span class="label-pill" style="font-size:9.5px;padding:0 5px;color:${esc(lbl.color)};background:${esc(lbl.bg)}">${esc(lbl.name)}</span>`
            : '';
        })
        .join('');

      const attachPill =
        m.attachments && m.attachments.length
          ? `<span class="m-mail-attach">📎 ${esc(m.attachments[0].name)}</span>`
          : '';

      const unreadDot = m.unread ? '<span class="m-unread-dot" aria-hidden="true"></span>' : '';

      return `
        <div class="m-mail-row-wrap ${m.unread ? 'unread' : ''}" data-m-email-id="${esc(m.id)}">
          ${avatarHtml}
          <div class="m-mail-copy">
            <div class="m-mail-top">
              <span class="m-mail-sender">${esc(m.sender)}</span>
              <span class="m-mail-time-wrap">
                <span class="m-mail-time">${esc(formatListTime12h(m.time))}</span>
                ${unreadDot}
              </span>
            </div>
            <div class="m-mail-sub-row">
              <div style="min-width:0;flex:1">
                <div class="m-mail-subject">${esc(m.subject)}</div>
                <div class="m-mail-snippet">${esc(m.snippet)}</div>
              </div>
              <button type="button" class="m-mail-star" data-m-star-id="${esc(m.id)}" aria-pressed="${m.starred}" aria-label="${m.starred ? 'Unstar' : 'Star'}">
                <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="currentColor">
                  ${
                    m.starred
                      ? '<path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>'
                      : '<path d="M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z"/>'
                  }
                </svg>
              </button>
            </div>
            ${labelPills || attachPill ? `<div class="m-mail-chips">${labelPills}${attachPill}</div>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

function formatAndroidShortDate(email) {
  if (email.isoDate) {
    const parts = String(email.isoDate).split('-').map(Number);
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
      const [, m, d] = parts;
      const mon = MONTHS_SHORT[m - 1] || 'Dec';
      return `${d} ${mon}`;
    }
  }
  if (email.dateFull) {
    const parsed = new Date(email.dateFull);
    if (!Number.isNaN(parsed.getTime())) {
      return `${parsed.getDate()} ${MONTHS_SHORT[parsed.getMonth()]}`;
    }
  }
  if (email.time && !/^\d{1,2}:\d{2}(\s*[AP]M)?$/i.test(String(email.time).trim())) {
    return email.time;
  }
  const now = new Date();
  return `${now.getDate()} ${MONTHS_SHORT[now.getMonth()]}`;
}

function formatAndroidDetailDate(email) {
  if (email.isoDate) {
    const parts = String(email.isoDate).split('-').map(Number);
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
      const [y, m, d] = parts;
      const mon = MONTHS_SHORT[m - 1] || 'Dec';
      const timeStr = email.isoTime && /^\d{1,2}:\d{2}/.test(email.isoTime)
        ? format12HourTime(email.isoTime)
        : '12:00 PM';
      return `${d} ${mon} ${y}, ${timeStr}`;
    }
  }
  if (email.dateFull) {
    const parsed = new Date(email.dateFull);
    if (!Number.isNaN(parsed.getTime())) {
      const d = parsed.getDate();
      const mon = MONTHS_SHORT[parsed.getMonth()];
      const y = parsed.getFullYear();
      const time12 = format12HourTime(`${parsed.getHours()}:${parsed.getMinutes()}`);
      return `${d} ${mon} ${y}, ${time12}`;
    }
    return email.dateFull;
  }
  return formatListTime12h(email.time || '');
}

function renderMobileDetail(email) {
  $('#m-gmail-list-header').hidden = true;
  $('#m-gmail-detail-header').hidden = false;
  $('#m-gmail-section-row').hidden = true;
  $('#android-gmail-list').hidden = true;
  $('#android-gmail-detail').hidden = false;
  $('#btn-m-compose').hidden = true;
  $('#m-gmail-bottom-tabs').hidden = false;

  const isHtml = email.bodyFormat === 'html';
  const avatarHtml = buildMobileAvatarHtml(email);
  const isSent = email.folder === 'sent';
  const rawRecipient = String(email.sender || '').replace(/^To:\s*/i, '').trim();
  const displaySender = isSent ? ACCOUNT_PROFILE.name : email.sender;
  const toSummaryLabel = isSent ? `to ${rawRecipient || 'recipient'}` : 'to me';
  const fromName = isSent ? ACCOUNT_PROFILE.name : email.sender;
  const fromEmail = isSent
    ? ACCOUNT_PROFILE.email
    : (email.senderEmail || `${String(email.sender || 'sender').toLowerCase().replace(/[^a-z0-9]+/g, '')}@mail.com`);
  const toEmail = isSent
    ? (email.senderEmail && email.senderEmail.toLowerCase() !== ACCOUNT_PROFILE.email.toLowerCase()
        ? email.senderEmail
        : rawRecipient || ACCOUNT_PROFILE.email)
    : ACCOUNT_PROFILE.email;
  const detailShortDateStr = formatAndroidShortDate(email);
  const detailDateStr = formatAndroidDetailDate(email);
  const mailedByDomain = (fromEmail.split('@')[1] || 'gmail.com').toLowerCase();
  const isInfoOpen = ui.phoneDetailInfoOpenForId === email.id;
  const isSecOpen = ui.phoneDetailSecOpenForId === email.id;

  const labelsHtml = email.labels
    .map((lid) => {
      const lbl = getLabelById(lid);
      return lbl
        ? `<span class="m-detail-chip" style="color:${esc(lbl.color)};background:${esc(lbl.bg)}">${esc(lbl.name)}</span>`
        : '';
    })
    .join('');

  const attachmentsHtml =
    email.attachments && email.attachments.length
      ? `<div class="m-detail-attachments">
          ${email.attachments
            .map(
              (att) => `
            <div class="m-detail-att-card">
              <span aria-hidden="true">📎</span>
              <div class="m-detail-att-info">
                <strong>${esc(att.name)}</strong>
                <span>${esc(att.size)}</span>
              </div>
            </div>
          `
            )
            .join('')}
        </div>`
      : '';

  const detailEl = $('#android-gmail-detail');
  detailEl.innerHTML = `
    <div class="m-detail-scroll scroller" id="m-detail-scroll">
      <div class="m-detail-head-row">
        <h2 class="m-detail-subject">${esc(email.subject)}<span class="m-detail-chip folder">${esc(titleCase(email.folder))}</span>${labelsHtml}</h2>
        <button type="button" class="m-mail-star" id="m-detail-star-btn" aria-pressed="${email.starred}" aria-label="Toggle star">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
            ${
              email.starred
                ? '<path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>'
                : '<path d="M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z"/>'
            }
          </svg>
        </button>
      </div>
      <div class="m-detail-meta">
        ${avatarHtml}
        <div class="m-detail-sender-col">
          <div class="m-detail-sender-line">
            <strong class="m-detail-sender-name">${esc(displaySender)}</strong>
            <span class="m-detail-time">${esc(detailShortDateStr)}</span>
          </div>
          <button type="button" class="m-detail-to-toggle" id="btn-m-detail-toggle" aria-expanded="${isInfoOpen}" aria-controls="m-detail-info-card">
            <span class="m-detail-to-text">${esc(toSummaryLabel)}</span>
            <svg class="m-detail-chevron${isInfoOpen ? ' open' : ''}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 9l6 6 6-6"/>
            </svg>
          </button>
        </div>
        <div class="m-detail-inline-actions">
          <button type="button" class="m-detail-inline-btn" id="m-hdr-react" aria-label="Add emoji reaction" title="Add reaction">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="8.8" stroke="currentColor" stroke-width="2.1"/>
              <circle cx="9.1" cy="10.2" r="1.45" fill="currentColor"/>
              <circle cx="14.9" cy="10.2" r="1.45" fill="currentColor"/>
              <path d="M8.1 13.8h7.8c-.45 2.05-1.95 3.2-3.9 3.2s-3.45-1.15-3.9-3.2Z" fill="currentColor"/>
            </svg>
          </button>
          <button type="button" class="m-detail-inline-btn" id="m-hdr-reply" aria-label="Reply" title="Reply">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="butt" stroke-linejoin="miter">
              <path d="M10.8 6.4L5.8 11.2L10.8 16"/>
              <path d="M6.2 11.2H15.1C17.3 11.2 18.6 12.5 18.6 14.7V18.2"/>
            </svg>
          </button>
          <button type="button" class="m-detail-inline-btn" id="m-hdr-more" aria-label="More options" title="More options">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="12" cy="6.6" r="1.9"/>
              <circle cx="12" cy="12" r="1.9"/>
              <circle cx="12" cy="17.4" r="1.9"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="m-detail-info-card" id="m-detail-info-card" ${isInfoOpen ? '' : 'hidden'}>
        <span class="m-info-label">From</span>
        <div class="m-info-val">
          <span class="m-info-sender">${esc(fromName)}</span>
          <span class="m-info-dot">&bull;</span>
          <span class="m-info-muted">${esc(fromEmail)}</span>
        </div>
        <span class="m-info-label">To</span>
        <div class="m-info-val m-info-muted">${esc(toEmail)}</div>
        <span class="m-info-label">Date</span>
        <div class="m-info-val m-info-dark">${esc(detailDateStr)}</div>
        <span class="m-info-label m-info-lock" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <rect x="5" y="10.5" width="14" height="10" rx="2"/>
            <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>
            <circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none"/>
          </svg>
        </span>
        <div class="m-info-val m-info-sec-col">
          <div class="m-info-dark">Standard encryption (TLS).</div>
          <button type="button" class="m-info-sec-link" id="btn-m-detail-sec" aria-expanded="${isSecOpen}">See security details</button>
          <div class="m-info-sec-extra" id="m-detail-sec-extra" ${isSecOpen ? '' : 'hidden'}>
            <div><span>mailed-by</span> ${esc(mailedByDomain)}</div>
            <div><span>signed-by</span> ${esc(mailedByDomain)}</div>
            <div><span>security</span> Standard encryption (TLS)</div>
          </div>
        </div>
      </div>
      ${isHtml ? '<div id="m-detail-html-host" class="m-detail-html-host"></div>' : `<div class="m-detail-body">${esc(email.body)}</div>`}
      ${attachmentsHtml}
    </div>
    <div class="m-detail-reply-bar">
      <button type="button" class="m-reply-btn" id="m-btn-reply">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round">
          <path d="M10.5 6.8L5.5 11.4L10.5 16"/>
          <path d="M6 11.4H14.8C17 11.4 18.5 12.8 18.5 15V18"/>
        </svg>
        <span>Reply</span>
      </button>
      <button type="button" class="m-reply-btn" id="m-btn-forward">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round">
          <path d="M13.5 6.8L18.5 11.4L13.5 16"/>
          <path d="M18 11.4H9.2C7 11.4 5.5 12.8 5.5 15V18"/>
        </svg>
        <span>Forward</span>
      </button>
      <button type="button" class="m-reply-react-btn" id="m-btn-react" aria-label="Add emoji reaction" title="Add reaction">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="8.8" stroke="currentColor" stroke-width="2.1"/>
          <circle cx="9.1" cy="10.2" r="1.45" fill="currentColor"/>
          <circle cx="14.9" cy="10.2" r="1.45" fill="currentColor"/>
          <path d="M8.1 13.8h7.8c-.45 2.05-1.95 3.2-3.9 3.2s-3.45-1.15-3.9-3.2Z" fill="currentColor"/>
        </svg>
      </button>
    </div>
  `;

  if (isHtml) {
    renderSafeHtmlInShadow($('#m-detail-html-host'), email.body);
  }

  const toggleDetailsCard = () => {
    const card = $('#m-detail-info-card');
    const btn = $('#btn-m-detail-toggle');
    const chevron = btn?.querySelector('.m-detail-chevron');
    if (!card || !btn) return;
    const willOpen = card.hidden;
    card.hidden = !willOpen;
    btn.setAttribute('aria-expanded', String(willOpen));
    chevron?.classList.toggle('open', willOpen);
    ui.phoneDetailInfoOpenForId = willOpen ? email.id : null;
  };

  $('#btn-m-detail-toggle')?.addEventListener('click', toggleDetailsCard);

  $('#btn-m-detail-sec')?.addEventListener('click', () => {
    const extra = $('#m-detail-sec-extra');
    const secBtn = $('#btn-m-detail-sec');
    if (!extra || !secBtn) return;
    const willOpen = extra.hidden;
    extra.hidden = !willOpen;
    secBtn.setAttribute('aria-expanded', String(willOpen));
    ui.phoneDetailSecOpenForId = willOpen ? email.id : null;
  });

  $('#m-detail-star-btn')?.addEventListener('click', () => {
    email.starred = !email.starred;
    persist();
    renderAll();
  });

  const handleReply = () => {
    openEmailEditor(null, {
      sender: `To: ${email.sender}`,
      senderEmail: ACCOUNT_PROFILE.email,
      subject: `Re: ${email.subject}`,
      folder: 'sent',
      unread: false,
    });
  };

  $('#m-hdr-reply')?.addEventListener('click', handleReply);
  $('#m-btn-reply')?.addEventListener('click', handleReply);

  $('#m-hdr-more')?.addEventListener('click', toggleDetailsCard);

  $('#m-btn-forward')?.addEventListener('click', () => {
    openEmailEditor(null, {
      sender: ACCOUNT_PROFILE.name,
      senderEmail: ACCOUNT_PROFILE.email,
      subject: `Fwd: ${email.subject}`,
      folder: 'sent',
      unread: false,
    });
  });
}

function renderMobileDrawer() {
  const inbox = data.emails.filter((e) => e.folder === 'inbox');
  const countCat = (cat) => inbox.filter((e) => e.category === cat && e.unread).length;

  const categories = [
    { key: 'primary', label: 'Primary', count: countCat('primary') },
    { key: 'promotions', label: 'Promotions', count: countCat('promotions') },
    { key: 'social', label: 'Social', count: countCat('social') },
    { key: 'updates', label: 'Updates', count: countCat('updates') },
  ];

  const folders = [
    { key: 'starred', label: 'Starred', count: data.emails.filter((e) => e.starred && e.folder !== 'trash' && e.folder !== 'spam').length },
    { key: 'snoozed', label: 'Snoozed', count: data.emails.filter((e) => e.folder === 'snoozed').length },
    { key: 'sent', label: 'Sent', count: data.emails.filter((e) => e.folder === 'sent').length },
    { key: 'drafts', label: 'Drafts', count: data.emails.filter((e) => e.folder === 'drafts').length },
    { key: 'all', label: 'All Mail', count: data.emails.filter((e) => e.folder !== 'trash' && e.folder !== 'spam').length },
    { key: 'spam', label: 'Spam', count: data.emails.filter((e) => e.folder === 'spam').length },
    { key: 'trash', label: 'Trash', count: data.emails.filter((e) => e.folder === 'trash').length },
  ];

  const catHtml = categories
    .map((c) => {
      const active = !ui.phoneLabelId && ui.phoneFolder === 'inbox' && ui.phoneCategory === c.key;
      return `
        <button type="button" class="m-drawer-item ${active ? 'active' : ''}" data-m-cat="${c.key}">
          <span class="m-drawer-item-left">${c.label}</span>
          <span class="m-drawer-count">${c.count || ''}</span>
        </button>
      `;
    })
    .join('');

  const folderHtml = folders
    .map((f) => {
      const active = !ui.phoneLabelId && ui.phoneFolder === f.key;
      return `
        <button type="button" class="m-drawer-item ${active ? 'active' : ''}" data-m-folder="${f.key}">
          <span class="m-drawer-item-left">${f.label}</span>
          <span class="m-drawer-count">${f.count || ''}</span>
        </button>
      `;
    })
    .join('');

  const labelHtml = data.labels
    .map((lbl) => {
      const active = ui.phoneLabelId === lbl.id;
      const cnt = data.emails.filter((e) => e.labels.includes(lbl.id) && e.folder !== 'trash' && e.folder !== 'spam').length;
      return `
        <button type="button" class="m-drawer-item ${active ? 'active' : ''}" data-m-label="${esc(lbl.id)}">
          <span class="m-drawer-item-left">
            <span class="label-dot" style="background:${esc(lbl.color)}"></span>
            <span>${esc(lbl.name)}</span>
          </span>
          <span class="m-drawer-count">${cnt || ''}</span>
        </button>
      `;
    })
    .join('');

  $('#m-drawer-items').innerHTML = `
    <div class="m-drawer-section">Inbox</div>
    ${catHtml}
    <div class="m-drawer-section">All Folders</div>
    ${folderHtml}
    <div class="m-drawer-section">Labels</div>
    ${labelHtml}
  `;
}

// ================= RICH VISUAL EMAIL EDITOR =================
function populateRuleLabelSelect() {
  const ruleSel = $('#rule-action-label');
  if (ruleSel) {
    ruleSel.innerHTML = data.labels.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
  }
}

function renderEditorLabels(selectedIds = []) {
  const group = $('#em-labels-group');
  if (!group) return;
  const set = new Set(selectedIds);
  group.innerHTML = data.labels
    .map(
      (lbl) => `
      <label class="label-check-pill" style="color:${esc(lbl.color)};background:${esc(lbl.bg)}">
        <input type="checkbox" name="emLabels" value="${esc(lbl.id)}" ${set.has(lbl.id) ? 'checked' : ''}>
        <span>${esc(lbl.name)}</span>
      </label>
    `
    )
    .join('');
}

let currentEditorMode = 'rich';
let savedRichRange = null;

function saveRichSelection() {
  const editor = $('#em-rich-editor');
  const sel = window.getSelection();
  if (!editor || !sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  if (editor.contains(range.commonAncestorContainer)) {
    savedRichRange = range.cloneRange();
  }
}

function restoreRichSelection() {
  const editor = $('#em-rich-editor');
  if (!editor) return;
  editor.focus();
  if (savedRichRange) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRichRange);
  }
}

function closeRichDrawers() {
  ['drawer-photo', 'drawer-link', 'drawer-cta'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  });
}

function toggleRichDrawer(id) {
  const target = document.getElementById(id);
  if (!target) return;
  const wasHidden = target.hidden;
  closeRichDrawers();
  target.hidden = !wasHidden;
  if (!target.hidden) {
    saveRichSelection();
    target.querySelector('input[type="text"], input[type="url"]')?.focus();
  }
}

function insertHtmlAtRichCursor(htmlSnippet) {
  restoreRichSelection();
  const editor = $('#em-rich-editor');
  try {
    document.execCommand('insertHTML', false, htmlSnippet);
  } catch {
    editor.insertAdjacentHTML('beforeend', htmlSnippet);
  }
  saveRichSelection();
}

function compressImageFileToDataUrl(file, maxWidth = 720) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(reader.result);
      img.onload = () => {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const isPng = file.type === 'image/png' && w * h < 350000;
        resolve(canvas.toDataURL(isPng ? 'image/png' : 'image/jpeg', 0.82));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function switchEditorMode(nextMode, { skipConvert = false } = {}) {
  const richShell = $('#em-rich-shell');
  const richEditor = $('#em-rich-editor');
  const textarea = $('#em-body');
  const sampleBtn = $('#btn-insert-html-sample');
  const previewWrap = $('#em-html-preview-wrap');

  if (!skipConvert && currentEditorMode !== nextMode) {
    if (currentEditorMode === 'rich' && nextMode === 'html') {
      textarea.value = richEditor.innerHTML.trim();
    } else if (currentEditorMode === 'rich' && nextMode === 'text') {
      textarea.value = htmlToPlainText(richEditor.innerHTML);
    } else if (currentEditorMode === 'html' && nextMode === 'rich') {
      await setSafeHtmlIntoElement(richEditor, textarea.value);
    } else if (currentEditorMode === 'html' && nextMode === 'text') {
      textarea.value = htmlToPlainText(textarea.value);
    } else if (currentEditorMode === 'text' && nextMode === 'rich') {
      await setSafeHtmlIntoElement(richEditor, plainTextToHtml(textarea.value));
    } else if (currentEditorMode === 'text' && nextMode === 'html') {
      textarea.value = plainTextToHtml(textarea.value);
    }
  }

  currentEditorMode = nextMode;
  closeRichDrawers();

  const isRich = nextMode === 'rich';
  const isHtml = nextMode === 'html';

  richShell.hidden = !isRich;
  textarea.hidden = isRich;
  textarea.classList.toggle('code-mode', isHtml);
  textarea.placeholder = isHtml
    ? 'Paste or type HTML email markup...'
    : 'Write the full plain-text email body here...';
  sampleBtn.hidden = nextMode === 'text';
  previewWrap.hidden = !isHtml;

  if (isHtml) {
    renderSafeHtmlInShadow($('#em-html-preview'), textarea.value || '<p style="color:#5f6368">HTML preview will appear here as you type...</p>');
  }
}

async function openEmailEditor(emailId = null, defaults = null) {
  const dlg = $('#email-editor-dialog');
  const form = $('#email-editor-form');
  const richEditor = $('#em-rich-editor');
  form.reset();
  closeRichDrawers();
  savedRichRange = null;

  const existing = emailId ? data.emails.find((m) => m.id === emailId) : null;
  let initialMode = 'rich';

  if (existing) {
    $('#email-editor-title').textContent = 'Edit Email';
    $('#btn-em-submit').textContent = 'Save Changes';
    $('#btn-em-delete-perm').hidden = false;
    $('#em-edit-id').value = existing.id;
    $('#em-sender').value = existing.sender;
    $('#em-email').value = existing.senderEmail;
    $('#em-subject').value = existing.subject;
    const { isoDate, isoTime } = parseDateFullToInputs(existing);
    $('#em-date').value = isoDate;
    $('#em-time').value = isoTime;
    $('#em-display-time').value = existing.time || '';
    $('#em-folder').value = existing.folder || 'inbox';
    $('#em-category').value = existing.category || 'primary';
    $('#em-unread').checked = Boolean(existing.unread);
    $('#em-starred').checked = Boolean(existing.starred);
    const hasFullHtmlMarkup = /<(?:style|html|head|body|table)\b/i.test(existing.body || '');
    initialMode = existing.bodyFormat === 'html' ? (hasFullHtmlMarkup ? 'html' : 'rich') : 'text';
    if (initialMode === 'rich') {
      await setSafeHtmlIntoElement(richEditor, existing.body || '');
      $('#em-body').value = existing.body || '';
    } else if (initialMode === 'html') {
      $('#em-body').value = existing.body || '';
      richEditor.innerHTML = '';
    } else {
      $('#em-body').value = existing.body || '';
      richEditor.innerHTML = '';
    }
    const firstAtt = existing.attachments && existing.attachments[0];
    $('#em-attach-name').value = firstAtt ? firstAtt.name : '';
    $('#em-attach-size').value = firstAtt ? firstAtt.size : '';
    renderEditorLabels(existing.labels || []);
  } else {
    $('#email-editor-title').textContent = 'Add Email';
    $('#btn-em-submit').textContent = 'Add Email';
    $('#btn-em-delete-perm').hidden = true;
    $('#em-edit-id').value = '';
    $('#em-sender').value = defaults?.sender || '';
    $('#em-email').value = defaults?.senderEmail || '';
    $('#em-subject').value = defaults?.subject || '';
    $('#em-date').value = getTodayPlainDate();
    $('#em-time').value = getCurrentPlainTime();
    $('#em-display-time').value = '';
    $('#em-folder').value = defaults?.folder || 'inbox';
    $('#em-category').value = ui.phoneCategory || 'primary';
    $('#em-unread').checked = defaults?.unread !== undefined ? defaults.unread : true;
    $('#em-starred').checked = false;
    richEditor.innerHTML = '';
    $('#em-body').value = '';
    initialMode = 'rich';
    renderEditorLabels(ui.phoneLabelId ? [ui.phoneLabelId] : []);
  }

  const fmtRadio = $(`input[name="emBodyFormat"][value="${initialMode}"]`);
  if (fmtRadio) fmtRadio.checked = true;
  await switchEditorMode(initialMode, { skipConvert: true });

  if (dlg && typeof dlg.showModal === 'function') {
    dlg.showModal();
  }
}

// ================= RULES ENGINE =================
function runEnabledRules() {
  const activeRules = data.rules.filter((r) => r.enabled);
  if (!activeRules.length) {
    showToast('No enabled rules to run');
    return;
  }

  let affected = 0;
  data.emails.forEach((email) => {
    if (email.folder === 'trash' || email.folder === 'spam') return;
    let touched = false;

    activeRules.forEach((rule) => {
      const terms = rule.conditionValue
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      let matched = false;

      if (rule.conditionType === 'keyword') {
        const hay = `${email.subject} ${email.body} ${email.snippet}`.toLowerCase();
        matched = terms.some((t) => hay.includes(t));
      } else if (rule.conditionType === 'sender') {
        const hay = `${email.sender} ${email.senderEmail}`.toLowerCase();
        matched = terms.some((t) => hay.includes(t));
      } else if (rule.conditionType === 'category') {
        matched = terms.includes(email.category.toLowerCase());
      }

      if (!matched) return;

      if (rule.actionType === 'label' && rule.actionValue) {
        if (!email.labels.includes(rule.actionValue)) {
          email.labels.push(rule.actionValue);
          touched = true;
        }
      } else if (rule.actionType === 'star') {
        if (!email.starred) {
          email.starred = true;
          touched = true;
        }
      } else if (rule.actionType === 'markRead') {
        if (email.unread) {
          email.unread = false;
          touched = true;
        }
      } else if (rule.actionType === 'archive') {
        if (email.folder === 'inbox') {
          email.folder = 'archived';
          touched = true;
        }
      }
    });

    if (touched) affected++;
  });

  persist();
  renderAll();
  showToast(
    affected > 0
      ? `Rules engine updated ${affected} message${affected === 1 ? '' : 's'}`
      : 'Rules ran — all matching messages already up to date'
  );
}

// ================= EVENT WIRING =================
function wireEvents() {
  const openModal = (id) => {
    const dlg = document.getElementById(id);
    if (dlg && typeof dlg.showModal === 'function') dlg.showModal();
  };

  // Studio view tabs (Split vs Phone-only, if present)
  $$('[data-view-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ui.studioView = btn.dataset.viewMode;
      renderStudioLayout();
    });
  });

  // ================= DASHBOARD EVENTS =================
  if ($('#view-dashboard')) {
    $('#btn-header-add-email')?.addEventListener('click', () => openEmailEditor(null));
    $('#btn-simulate-email')?.addEventListener('click', () => openEmailEditor(null));

    $('#btn-run-rules')?.addEventListener('click', runEnabledRules);
    $('#btn-run-rules-top')?.addEventListener('click', runEnabledRules);
    $('#btn-add-rule')?.addEventListener('click', () => openModal('rule-dialog'));
    $('#btn-dash-add-label')?.addEventListener('click', () => openModal('label-dialog'));

    $('#btn-reset-demo')?.addEventListener('click', () => {
      data = {
        emails: structuredClone(DEFAULT_EMAILS),
        labels: structuredClone(DEFAULT_LABELS),
        rules: structuredClone(DEFAULT_RULES),
      };
      ui.phoneOpenEmailId = null;
      ui.phoneLabelId = null;
      ui.phoneFolder = 'inbox';
      ui.phoneCategory = 'primary';
      persist();
      renderAll();
      showToast('Inbox & mobile data reset');
    });

    // Bulk triage buttons
    $('.triage-actions-grid')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-triage]');
      if (!btn) return;
      const type = btn.dataset.triage;
      let count = 0;

      if (type === 'mark-promos-read') {
        data.emails.forEach((m) => {
          if (m.folder === 'inbox' && m.category === 'promotions' && m.unread) {
            m.unread = false;
            count++;
          }
        });
        showToast(count ? `Marked ${count} promotion${count > 1 ? 's' : ''} as read` : 'No unread promotions left');
      } else if (type === 'archive-read') {
        data.emails.forEach((m) => {
          if (m.folder === 'inbox' && !m.unread) {
            m.folder = 'archived';
            count++;
          }
        });
        showToast(count ? `Archived ${count} read inbox message${count > 1 ? 's' : ''}` : 'No read emails in Inbox to archive');
      } else if (type === 'star-vip') {
        data.emails.forEach((m) => {
          if (m.labels.includes('vip') && !m.starred) {
            m.starred = true;
            count++;
          }
        });
        showToast(count ? `Starred ${count} VIP email${count > 1 ? 's' : ''}` : 'All VIP emails are already starred');
      } else if (type === 'purge-junk') {
        const before = data.emails.length;
        data.emails = data.emails.filter((m) => m.folder !== 'spam' && m.folder !== 'trash');
        count = before - data.emails.length;
        showToast(count ? `Cleared ${count} spam & trash item${count > 1 ? 's' : ''}` : 'Spam & Trash already empty');
      }

      persist();
      renderAll();
    });

    // Dashboard Label Manager
    $('#dash-labels-list')?.addEventListener('click', (e) => {
      const jump = e.target.closest('[data-dash-jump-label]');
      if (jump) {
        if ($('#android-screen')) {
          ui.phoneScreen = 'gmail';
          ui.phoneLabelId = jump.dataset.dashJumpLabel;
          ui.phoneOpenEmailId = null;
          renderAndroidPhone();
        } else {
          window.open(`/?label=${encodeURIComponent(jump.dataset.dashJumpLabel)}`, '_blank', 'noopener');
        }
        return;
      }

      const del = e.target.closest('[data-delete-label]');
      if (del) {
        const id = del.dataset.deleteLabel;
        const lbl = getLabelById(id);
        data.labels = data.labels.filter((l) => l.id !== id);
        data.emails.forEach((m) => {
          m.labels = m.labels.filter((lid) => lid !== id);
        });
        if (ui.phoneLabelId === id) ui.phoneLabelId = null;
        persist();
        renderAll();
        showToast(`Deleted label "${lbl?.name || id}"`);
      }
    });

    // Dashboard Rules
    $('#dash-rules-list')?.addEventListener('change', (e) => {
      const chk = e.target.closest('[data-toggle-rule]');
      if (!chk) return;
      const rule = data.rules.find((r) => r.id === chk.dataset.toggleRule);
      if (rule) {
        rule.enabled = chk.checked;
        persist();
        showToast(`Rule "${rule.name}" ${rule.enabled ? 'enabled' : 'disabled'}`);
      }
    });

    $('#dash-rules-list')?.addEventListener('click', (e) => {
      const del = e.target.closest('[data-delete-rule]');
      if (!del) return;
      data.rules = data.rules.filter((r) => r.id !== del.dataset.deleteRule);
      persist();
      renderAll();
      showToast('Rule deleted');
    });

    // Dashboard Emails Manager filters & actions
    $('#dash-search')?.addEventListener('input', (e) => {
      ui.dashSearch = e.target.value;
      renderDashboardView();
    });
    $('#dash-filter-folder')?.addEventListener('change', (e) => {
      ui.dashFolderFilter = e.target.value;
      renderDashboardView();
    });
    $('#dash-filter-status')?.addEventListener('change', (e) => {
      ui.dashStatusFilter = e.target.value;
      renderDashboardView();
    });

    $('#dash-messages-tbody')?.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-move-folder]');
      if (!sel) return;
      const email = data.emails.find((m) => m.id === sel.dataset.moveFolder);
      if (email) {
        email.folder = sel.value;
        persist();
        renderAll();
        showToast(`Moved "${email.subject.slice(0, 26)}…" to ${sel.value}`);
      }
    });

    $('#dash-messages-tbody')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dash-action]');
      if (!btn) return;
      const email = data.emails.find((m) => m.id === btn.dataset.id);
      if (!email) return;
      const act = btn.dataset.dashAction;

      if (act === 'open') {
        email.unread = false;
        persist();
        if ($('#android-screen')) {
          ui.phoneScreen = 'gmail';
          ui.phoneOpenEmailId = email.id;
          ui.phoneDrawerOpen = false;
          ui.phoneAccountOpen = false;
          renderAll();
        } else {
          renderAll();
          window.open(`/?email=${encodeURIComponent(email.id)}`, '_blank', 'noopener');
        }
      } else if (act === 'edit') {
        openEmailEditor(email.id);
      } else if (act === 'toggleRead') {
        email.unread = !email.unread;
        persist();
        renderAll();
      } else if (act === 'star') {
        email.starred = !email.starred;
        persist();
        renderAll();
      }
    });
  }

  // ================= ANDROID PHONE INTERACTIONS =================
  if ($('#android-screen')) {
    const cycleWallpaper = () => {
      ui.wallpaperIdx = (ui.wallpaperIdx + 1) % WALLPAPERS.length;
      renderAndroidPhone();
    };

    $('#btn-phone-go-home')?.addEventListener('click', () => {
      ui.phoneScreen = 'home';
      ui.phoneDrawerOpen = false;
      ui.phoneAccountOpen = false;
      renderAndroidPhone();
    });

    $('#btn-phone-go-gmail')?.addEventListener('click', () => {
      ui.phoneScreen = 'gmail';
      renderAndroidPhone();
    });

    $('#btn-android-wallpaper')?.addEventListener('click', cycleWallpaper);
    $('#android-app-settings')?.addEventListener('click', cycleWallpaper);

    $('#btn-android-cursor')?.addEventListener('click', () => {
      const dev = $('#android-device');
      const btn = $('#btn-android-cursor');
      if (!dev || !btn) return;
      const hidden = dev.classList.toggle('hide-cursor');
      $('#m-detail-html-host')?.classList.toggle('hide-cursor', hidden);
      btn.classList.toggle('active', hidden);
      btn.setAttribute('aria-pressed', String(hidden));
      btn.textContent = hidden ? 'No Cursor' : 'Cursor On';
    });

    const enableTouchDragScroll = (el) => {
      if (!el) return;
      let pointerDown = false;
      let startY = 0;
      let startScrollTop = 0;
      let dragged = false;
      let activeTarget = el;

      el.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch') return; // let native touch momentum scrolling handle mobile
        if (e.button !== 0) return;
        if (e.target.closest('input, textarea, select')) return;
        activeTarget = el.id === 'android-gmail-detail' ? (el.querySelector('#m-detail-scroll') || el) : el;
        pointerDown = true;
        dragged = false;
        startY = e.clientY;
        startScrollTop = activeTarget.scrollTop;
      });

      window.addEventListener('pointermove', (e) => {
        if (!pointerDown) return;
        const dy = e.clientY - startY;
        if (Math.abs(dy) > 6) {
          dragged = true;
          $('#android-screen')?.classList.add('is-dragging');
        }
        if (dragged) {
          activeTarget.scrollTop = startScrollTop - dy;
        }
      });

      window.addEventListener('pointerup', () => {
        if (!pointerDown) return;
        pointerDown = false;
        $('#android-screen')?.classList.remove('is-dragging');
        if (dragged) {
          el.dataset.justDragged = '1';
          setTimeout(() => {
            delete el.dataset.justDragged;
          }, 60);
        }
      });

      el.addEventListener(
        'click',
        (e) => {
          if (el.dataset.justDragged === '1') {
            e.preventDefault();
            e.stopPropagation();
          }
        },
        true
      );
    };

    enableTouchDragScroll($('#android-gmail-list'));
    enableTouchDragScroll($('#android-gmail-detail'));
    enableTouchDragScroll($('#m-account-overlay'));
    enableTouchDragScroll($('#m-gmail-drawer'));

    $('#btn-miui-google-folder')?.addEventListener('click', () => {
      const folder = $('#miui-google-folder');
      if (folder) folder.hidden = false;
    });

    $('#miui-google-folder')?.addEventListener('click', (e) => {
      if (!e.target.closest('#android-app-gmail')) {
        e.currentTarget.hidden = true;
      }
    });

    $('#android-app-gmail')?.addEventListener('click', () => {
      const folder = $('#miui-google-folder');
      if (folder) folder.hidden = true;
      ui.phoneScreen = 'gmail';
      ui.phoneOpenEmailId = null;
      renderAndroidPhone();
    });

    $('#android-notif-card')?.addEventListener('click', (e) => {
      const id = e.currentTarget.dataset.emailId;
      ui.phoneScreen = 'gmail';
      if (id) {
        const email = data.emails.find((m) => m.id === id);
        if (email) email.unread = false;
        ui.phoneOpenEmailId = id;
        persist();
        renderAll();
      } else {
        renderAndroidPhone();
      }
    });

    $('#btn-android-home-pill')?.addEventListener('click', () => {
      ui.phoneScreen = 'home';
      ui.phoneDrawerOpen = false;
      ui.phoneAccountOpen = false;
      const folder = $('#miui-google-folder');
      if (folder) folder.hidden = true;
      renderAndroidPhone();
    });

    // Swipeable 2-Page Android Home Screen Controls (dots + mouse drag + scroll sync)
    const homePager = $('#miui-pages-viewport');
    const pageDots = $$('[data-go-page]');
    const syncPageDots = () => {
      if (!homePager) return;
      const w = homePager.clientWidth || 1;
      const idx = Math.round(homePager.scrollLeft / w);
      pageDots.forEach((dot) => {
        dot.classList.toggle('active', Number(dot.dataset.goPage) === idx);
      });
    };
    homePager?.addEventListener('scroll', syncPageDots, { passive: true });
    pageDots.forEach((dot) => {
      dot.addEventListener('click', () => {
        if (!homePager) return;
        const page = Number(dot.dataset.goPage) || 0;
        homePager.scrollTo({ left: page * homePager.clientWidth, behavior: 'smooth' });
      });
    });

    if (homePager) {
      let dragDown = false;
      let startX = 0;
      let startScrollLeft = 0;
      let didDragX = false;
      homePager.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch' || e.button !== 0) return;
        dragDown = true;
        didDragX = false;
        startX = e.clientX;
        startScrollLeft = homePager.scrollLeft;
      });
      window.addEventListener('pointermove', (e) => {
        if (!dragDown) return;
        const dx = e.clientX - startX;
        if (Math.abs(dx) > 8) didDragX = true;
        if (didDragX) {
          homePager.style.scrollSnapType = 'none';
          homePager.scrollLeft = startScrollLeft - dx;
        }
      });
      window.addEventListener('pointerup', () => {
        if (!dragDown) return;
        dragDown = false;
        if (didDragX) {
          homePager.style.scrollSnapType = 'x mandatory';
          const w = homePager.clientWidth || 1;
          const targetPage = Math.round(homePager.scrollLeft / w);
          homePager.scrollTo({ left: targetPage * w, behavior: 'smooth' });
          homePager.dataset.justDragged = '1';
          setTimeout(() => delete homePager.dataset.justDragged, 80);
        }
      });
      homePager.addEventListener(
        'click',
        (e) => {
          if (homePager.dataset.justDragged === '1') {
            e.preventDefault();
            e.stopPropagation();
          }
        },
        true
      );
    }

    // ================= NOVAX SCREEN-BY-SCREEN INTERACTIVE FLOW =================
    let nvxSplashTimer = null;
    let nvxSheetTimer = null;

    const maskAccountEmail = (raw) => {
      const val = String(raw || '').trim() || ACCOUNT_PROFILE.email;
      const atIdx = val.indexOf('@');
      if (atIdx > 0) {
        return `${val[0]}****${val.slice(atIdx)}`;
      }
      return val.length > 2 ? `${val.slice(0, 2)}****${val.slice(-2)}` : 'a****@gmail.com';
    };

    const showNovaxStep = (step) => {
      clearTimeout(nvxSplashTimer);
      clearTimeout(nvxSheetTimer);
      ui.novaxStep = step;
      ['splash', 'home', 'welcome', 'login', 'passkey', 'password', 'signedin'].forEach((s) => {
        const el = $(`#nvx-step-${s}`);
        if (el) el.hidden = s !== step;
      });

      const masked = maskAccountEmail(ui.novaxEmail);
      if ($('#nvx-passkey-email')) $('#nvx-passkey-email').textContent = masked;
      if ($('#nvx-pwd-email')) $('#nvx-pwd-email').textContent = masked;

      if (step === 'splash') {
        nvxSplashTimer = setTimeout(() => {
          if (ui.phoneScreen === 'novax' && ui.novaxStep === 'splash') {
            showNovaxStep('home');
          }
        }, 1100);
      } else if (step === 'passkey') {
        if ($('#nvx-passkey-verifying')) $('#nvx-passkey-verifying').hidden = false;
        if ($('#nvx-passkey-cancelled')) $('#nvx-passkey-cancelled').hidden = true;
        if ($('#nvx-passkey-sheet')) $('#nvx-passkey-sheet').hidden = true;
        if ($('#nvx-opt-usb')) $('#nvx-opt-usb').hidden = true;
        if ($('#btn-nvx-sheet-more')) $('#btn-nvx-sheet-more').hidden = false;
        nvxSheetTimer = setTimeout(() => {
          if (ui.phoneScreen === 'novax' && ui.novaxStep === 'passkey') {
            if ($('#nvx-passkey-sheet')) $('#nvx-passkey-sheet').hidden = false;
          }
        }, 450);
      }
    };

    $('#btn-app-novax')?.addEventListener('click', () => {
      ui.phoneScreen = 'novax';
      renderAndroidPhone();
      showNovaxStep('splash');
    });

    $$('[data-nvx-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $$('[data-nvx-mode]').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    $('#btn-nvx-open-welcome')?.addEventListener('click', () => showNovaxStep('welcome'));
    $('#btn-nvx-welcome-close')?.addEventListener('click', () => showNovaxStep('home'));
    $('#btn-nvx-login-close')?.addEventListener('click', () => showNovaxStep('home'));
    $('#btn-nvx-goto-login')?.addEventListener('click', () => showNovaxStep('login'));
    $('#btn-nvx-goto-register')?.addEventListener('click', () => showNovaxStep('welcome'));
    $('#btn-nvx-register')?.addEventListener('click', () => {
      const val = $('#nvx-reg-input')?.value.trim();
      if (val) ui.novaxEmail = val;
      showNovaxStep('passkey');
    });
    $('#btn-nvx-reg-google')?.addEventListener('click', () => {
      ui.novaxEmail = ACCOUNT_PROFILE.email;
      showNovaxStep('passkey');
    });

    const loginEmailInput = $('#nvx-login-email');
    const clearEmailBtn = $('#btn-nvx-clear-email');
    loginEmailInput?.addEventListener('input', () => {
      if (clearEmailBtn) clearEmailBtn.hidden = !loginEmailInput.value;
    });
    clearEmailBtn?.addEventListener('click', () => {
      if (loginEmailInput) {
        loginEmailInput.value = '';
        loginEmailInput.focus();
      }
      clearEmailBtn.hidden = true;
    });

    const startNovaxLogin = () => {
      const btn = $('#btn-nvx-login-submit');
      const txt = btn?.querySelector('.nvx-btn-text');
      const bars = btn?.querySelector('.nvx-loader-bars');
      ui.novaxEmail = loginEmailInput?.value.trim() || ACCOUNT_PROFILE.email;
      if (txt) txt.hidden = true;
      if (bars) bars.hidden = false;
      setTimeout(() => {
        if (txt) txt.hidden = false;
        if (bars) bars.hidden = true;
        if (ui.phoneScreen === 'novax') {
          showNovaxStep('passkey');
        }
      }, 750);
    };

    $('#btn-nvx-login-submit')?.addEventListener('click', startNovaxLogin);
    $('#btn-nvx-login-passkey')?.addEventListener('click', () => {
      ui.novaxEmail = loginEmailInput?.value.trim() || ACCOUNT_PROFILE.email;
      showNovaxStep('passkey');
    });
    $('#btn-nvx-login-google')?.addEventListener('click', () => {
      ui.novaxEmail = ACCOUNT_PROFILE.email;
      showNovaxStep('passkey');
    });

    const cancelPasskeySheet = () => {
      if ($('#nvx-passkey-sheet')) $('#nvx-passkey-sheet').hidden = true;
      if ($('#nvx-passkey-verifying')) $('#nvx-passkey-verifying').hidden = true;
      if ($('#nvx-passkey-cancelled')) $('#nvx-passkey-cancelled').hidden = false;
    };

    $('#btn-nvx-passkey-back')?.addEventListener('click', () => showNovaxStep('login'));
    $('#btn-nvx-sheet-close')?.addEventListener('click', cancelPasskeySheet);
    $('#nvx-passkey-sheet')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) cancelPasskeySheet();
    });
    $('#btn-nvx-sheet-more')?.addEventListener('click', () => {
      if ($('#nvx-opt-usb')) $('#nvx-opt-usb').hidden = false;
      if ($('#btn-nvx-sheet-more')) $('#btn-nvx-sheet-more').hidden = true;
    });
    $('#nvx-opt-usb')?.addEventListener('click', cancelPasskeySheet);
    $('#nvx-opt-other')?.addEventListener('click', cancelPasskeySheet);

    $('#btn-nvx-verify-again')?.addEventListener('click', () => {
      if ($('#nvx-passkey-verifying')) $('#nvx-passkey-verifying').hidden = false;
      if ($('#nvx-passkey-cancelled')) $('#nvx-passkey-cancelled').hidden = true;
      if ($('#nvx-opt-usb')) $('#nvx-opt-usb').hidden = true;
      if ($('#btn-nvx-sheet-more')) $('#btn-nvx-sheet-more').hidden = false;
      if ($('#nvx-passkey-sheet')) $('#nvx-passkey-sheet').hidden = false;
    });

    $('#btn-nvx-login-with-pwd')?.addEventListener('click', () => {
      if ($('#nvx-pwd-input')) $('#nvx-pwd-input').value = '';
      if ($('#btn-nvx-clear-pwd')) $('#btn-nvx-clear-pwd').hidden = true;
      showNovaxStep('password');
    });

    $('#btn-nvx-pwd-back')?.addEventListener('click', () => {
      showNovaxStep('passkey');
      clearTimeout(nvxSheetTimer);
      cancelPasskeySheet();
    });

    const pwdInput = $('#nvx-pwd-input');
    const clearPwdBtn = $('#btn-nvx-clear-pwd');
    pwdInput?.addEventListener('input', () => {
      if (clearPwdBtn) clearPwdBtn.hidden = !pwdInput.value;
    });
    clearPwdBtn?.addEventListener('click', () => {
      if (pwdInput) {
        pwdInput.value = '';
        pwdInput.focus();
      }
      clearPwdBtn.hidden = true;
    });
    $('#btn-nvx-toggle-pwd')?.addEventListener('click', () => {
      if (!pwdInput) return;
      const show = pwdInput.type === 'password';
      pwdInput.type = show ? 'text' : 'password';
      const slash = $('#nvx-eye-slash');
      if (slash) slash.style.display = show ? 'none' : '';
    });

    $('#btn-nvx-pwd-continue')?.addEventListener('click', () => {
      // Purely local UI transition; clear password field immediately without transmitting/storing
      if (pwdInput) {
        pwdInput.value = '';
        pwdInput.type = 'password';
      }
      if (clearPwdBtn) clearPwdBtn.hidden = true;
      if ($('#nvx-signedin-account')) {
        $('#nvx-signedin-account').textContent = ui.novaxEmail || ACCOUNT_PROFILE.email;
      }
      showNovaxStep('signedin');
    });

    $('#btn-nvx-signout')?.addEventListener('click', () => showNovaxStep('home'));
    $('#btn-nvx-signedin-home')?.addEventListener('click', () => showNovaxStep('home'));

    $$('[data-android-app]').forEach((btn) => {
      btn.addEventListener('click', () => {
        showToast(`${btn.dataset.androidApp} icon tapped on Android Home Screen`);
      });
    });

    $('#m-gmail-search-input')?.addEventListener('input', (e) => {
      ui.phoneSearch = e.target.value;
      renderMobileList();
    });

    $('#btn-m-drawer-open')?.addEventListener('click', () => {
      ui.phoneDrawerOpen = true;
      renderAndroidPhone();
    });
    $('#m-drawer-backdrop')?.addEventListener('click', () => {
      ui.phoneDrawerOpen = false;
      renderAndroidPhone();
    });
    $('#m-drawer-items')?.addEventListener('click', (e) => {
      const catBtn = e.target.closest('[data-m-cat]');
      const folBtn = e.target.closest('[data-m-folder]');
      const lblBtn = e.target.closest('[data-m-label]');
      if (catBtn) {
        ui.phoneFolder = 'inbox';
        ui.phoneCategory = catBtn.dataset.mCat;
        ui.phoneLabelId = null;
      } else if (folBtn) {
        ui.phoneFolder = folBtn.dataset.mFolder;
        ui.phoneLabelId = null;
      } else if (lblBtn) {
        ui.phoneLabelId = lblBtn.dataset.mLabel;
      } else {
        return;
      }
      ui.phoneOpenEmailId = null;
      ui.phoneDrawerOpen = false;
      renderAndroidPhone();
    });

    $('#btn-m-account')?.addEventListener('click', () => {
      ui.phoneAccountOpen = true;
      renderAndroidPhone();
    });
    $('#btn-m-acc-close')?.addEventListener('click', () => {
      ui.phoneAccountOpen = false;
      renderAndroidPhone();
    });
    $('#btn-m-acc-collapse')?.addEventListener('click', () => {
      const col = $('#m-acc-collapsible');
      const btn = $('#btn-m-acc-collapse');
      col.hidden = !col.hidden;
      btn.classList.toggle('collapsed', col.hidden);
      btn.setAttribute('aria-expanded', String(!col.hidden));
    });
    $$('[data-acc-toast]').forEach((btn) => {
      btn.addEventListener('click', () => {
        showToast(btn.dataset.accToast);
      });
    });

    $('#android-gmail-list')?.addEventListener('click', (e) => {
      const starBtn = e.target.closest('[data-m-star-id]');
      if (starBtn) {
        e.stopPropagation();
        const email = data.emails.find((m) => m.id === starBtn.dataset.mStarId);
        if (email) {
          email.starred = !email.starred;
          persist();
          renderAll();
        }
        return;
      }

      const row = e.target.closest('[data-m-email-id]');
      if (row) {
        const email = data.emails.find((m) => m.id === row.dataset.mEmailId);
        if (email) {
          email.unread = false;
          ui.phoneOpenEmailId = email.id;
          persist();
          renderAll();
        }
      }
    });

    $('#btn-m-detail-back')?.addEventListener('click', () => {
      ui.phoneOpenEmailId = null;
      renderAndroidPhone();
    });
    $('#m-act-archive')?.addEventListener('click', () => {
      const email = data.emails.find((m) => m.id === ui.phoneOpenEmailId);
      if (email) {
        email.folder = 'archived';
        ui.phoneOpenEmailId = null;
        persist();
        renderAll();
      }
    });
    $('#m-act-trash')?.addEventListener('click', () => {
      const email = data.emails.find((m) => m.id === ui.phoneOpenEmailId);
      if (email) {
        email.folder = 'trash';
        ui.phoneOpenEmailId = null;
        persist();
        renderAll();
      }
    });
    $('#m-act-unread')?.addEventListener('click', () => {
      const email = data.emails.find((m) => m.id === ui.phoneOpenEmailId);
      if (email) {
        email.unread = true;
        ui.phoneOpenEmailId = null;
        persist();
        renderAll();
      }
    });
    $('#m-act-edit')?.addEventListener('click', () => {
      if (ui.phoneOpenEmailId && $('#email-editor-dialog')) {
        openEmailEditor(ui.phoneOpenEmailId);
      }
    });

    $('#btn-m-compose')?.addEventListener('click', () => {
      if ($('#email-editor-dialog')) {
        openEmailEditor(null, {
          sender: ACCOUNT_PROFILE.name,
          senderEmail: ACCOUNT_PROFILE.email,
          folder: 'sent',
          unread: false,
        });
      }
    });

    $('#btn-m-tab-mail')?.addEventListener('click', () => {
      ui.phoneOpenEmailId = null;
      renderAndroidPhone();
    });
    $('#btn-m-tab-meet')?.addEventListener('click', () => {
      showToast('Google Meet');
    });
  }

  // ================= MODAL DIALOGS & RICH EDITOR =================
  $$('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDialog)?.close();
    });
  });

  if ($('#email-editor-form')) {
    $('#rule-action-type')?.addEventListener('change', (e) => {
      $('#rule-action-label-wrap').hidden = e.target.value !== 'label';
    });

    $('#rule-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const actionType = $('#rule-action-type').value;
      data.rules.unshift({
        id: `rule-${Date.now()}`,
        name: $('#rule-name').value.trim(),
        conditionType: $('#rule-cond-type').value,
        conditionValue: $('#rule-cond-value').value.trim(),
        actionType,
        actionValue: actionType === 'label' ? $('#rule-action-label').value : '',
        enabled: true,
        matchCount: 0,
      });
      $('#rule-form').reset();
      $('#rule-action-label-wrap').hidden = false;
      $('#rule-dialog').close();
      persist();
      renderAll();
      showToast('Auto-filter rule created');
    });

    $('#label-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('#label-name-input').value.trim();
      if (!name) return;
      const [color, bg] = $('input[name="labelColor"]:checked').value.split('|');
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36).slice(-3);
      data.labels.push({ id, name, color, bg });
      $('#label-form').reset();
      $('#label-dialog').close();
      persist();
      renderAll();
      showToast(`Created label "${name}"`);
    });

  // Rich Editor controls
  $$('input[name="emBodyFormat"]').forEach((radio) => {
    radio.addEventListener('change', () => switchEditorMode(radio.value));
  });

  $('#em-body').addEventListener('input', () => {
    if (currentEditorMode === 'html') {
      renderSafeHtmlInShadow($('#em-html-preview'), $('#em-body').value || '<p style="color:#5f6368">HTML preview will appear here as you type...</p>');
    }
  });

  $('#btn-insert-html-sample').addEventListener('click', async () => {
    if (currentEditorMode === 'rich') {
      await setSafeHtmlIntoElement($('#em-rich-editor'), SAMPLE_HTML_EMAIL);
    } else {
      $('#em-body').value = SAMPLE_HTML_EMAIL;
      renderSafeHtmlInShadow($('#em-html-preview'), SAMPLE_HTML_EMAIL);
    }
    showToast('Sample email template inserted');
  });

  const richEditorEl = $('#em-rich-editor');
  const updateRichToolbarState = () => {
    $$('.rich-btn[data-cmd]').forEach((btn) => {
      const cmd = btn.dataset.cmd;
      if (['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList'].includes(cmd)) {
        try {
          btn.setAttribute('aria-pressed', String(document.queryCommandState(cmd)));
        } catch {
          // ignore
        }
      }
    });
  };

  richEditorEl.addEventListener('keyup', () => {
    saveRichSelection();
    updateRichToolbarState();
  });
  richEditorEl.addEventListener('mouseup', () => {
    saveRichSelection();
    updateRichToolbarState();
  });
  richEditorEl.addEventListener('blur', saveRichSelection);

  richEditorEl.addEventListener('paste', async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((item) => item.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    try {
      const dataUrl = await compressImageFileToDataUrl(file);
      insertHtmlAtRichCursor(`<img src="${dataUrl}" alt="Pasted photo" style="max-width:100%;height:auto;border-radius:8px;margin:8px 0;">`);
      showToast('Photo pasted into email body');
    } catch {
      showToast('Could not read pasted image');
    }
  });

  $('.rich-toolbar').addEventListener('mousedown', (e) => {
    if (e.target.closest('.rich-btn')) e.preventDefault();
  });

  $('.rich-toolbar').addEventListener('click', (e) => {
    const btn = e.target.closest('.rich-btn[data-cmd]');
    if (!btn) return;
    restoreRichSelection();
    try {
      document.execCommand('styleWithCSS', false, true);
    } catch {
      // ignore
    }
    document.execCommand(btn.dataset.cmd, false, null);
    saveRichSelection();
    updateRichToolbarState();
  });

  $('#rich-block-select').addEventListener('change', (e) => {
    restoreRichSelection();
    document.execCommand('formatBlock', false, e.target.value);
    saveRichSelection();
  });

  $('#rich-size-select').addEventListener('change', (e) => {
    if (!e.target.value) return;
    restoreRichSelection();
    document.execCommand('fontSize', false, e.target.value);
    e.target.value = '';
    saveRichSelection();
  });

  $('#rich-fore-color').addEventListener('input', (e) => {
    const color = e.target.value;
    $('#rich-fore-bar').style.background = color;
    restoreRichSelection();
    try {
      document.execCommand('styleWithCSS', false, true);
    } catch {
      // ignore
    }
    document.execCommand('foreColor', false, color);
    saveRichSelection();
  });

  $('#rich-bg-color').addEventListener('input', (e) => {
    const color = e.target.value;
    $('#rich-bg-bar').style.background = color;
    restoreRichSelection();
    try {
      document.execCommand('styleWithCSS', false, true);
    } catch {
      // ignore
    }
    if (!document.execCommand('hiliteColor', false, color)) {
      document.execCommand('backColor', false, color);
    }
    saveRichSelection();
  });

  $('#btn-rich-photo').addEventListener('click', () => toggleRichDrawer('drawer-photo'));
  $('#btn-rich-link').addEventListener('click', () => toggleRichDrawer('drawer-link'));
  $('#btn-rich-cta').addEventListener('click', () => toggleRichDrawer('drawer-cta'));

  $$('[data-close-drawer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDrawer).hidden = true;
    });
  });

  $('#rich-photo-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const width = $('#rich-photo-width').value || '100%';
      const dataUrl = await compressImageFileToDataUrl(file);
      insertHtmlAtRichCursor(
        `<img src="${dataUrl}" alt="${esc(file.name)}" style="width:${esc(width)};max-width:100%;height:auto;border-radius:8px;margin:8px 0;">`
      );
      e.target.value = '';
      closeRichDrawers();
      showToast(`Inserted photo "${file.name}"`);
    } catch {
      showToast('Failed to load image file');
    }
  });

  $('#btn-insert-photo-url').addEventListener('click', () => {
    const url = $('#rich-photo-url').value.trim();
    if (!url || !/^https?:\/\/|^data:image\//i.test(url)) {
      showToast('Enter a valid http(s) image URL or upload a file');
      return;
    }
    const width = $('#rich-photo-width').value || '100%';
    insertHtmlAtRichCursor(
      `<img src="${esc(url)}" alt="Embedded photo" style="width:${esc(width)};max-width:100%;height:auto;border-radius:8px;margin:8px 0;">`
    );
    $('#rich-photo-url').value = '';
    closeRichDrawers();
    showToast('Photo inserted');
  });

  $('#btn-insert-link-confirm').addEventListener('click', () => {
    const url = $('#rich-link-url').value.trim();
    const label = $('#rich-link-text').value.trim();
    if (!url || !/^https?:\/\/|^mailto:/i.test(url)) {
      showToast('Enter a valid https:// or mailto: URL');
      return;
    }
    restoreRichSelection();
    const selectedText = window.getSelection()?.toString() || '';
    const linkText = label || selectedText || url;
    insertHtmlAtRichCursor(
      `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="color:#0b57d0;text-decoration:underline;">${esc(linkText)}</a>`
    );
    $('#rich-link-text').value = '';
    $('#rich-link-url').value = '';
    closeRichDrawers();
    showToast('Link inserted');
  });

  $('#rich-cta-color').addEventListener('input', (e) => {
    $('#rich-cta-color-bar').style.background = e.target.value;
  });

  $('#btn-insert-cta-confirm').addEventListener('click', () => {
    const label = $('#rich-cta-label').value.trim() || 'Learn More';
    const url = $('#rich-cta-url').value.trim() || 'https://example.com';
    const bg = $('#rich-cta-color').value || '#0b57d0';
    if (!/^https?:\/\/|^mailto:/i.test(url)) {
      showToast('Enter a valid https:// URL for the button');
      return;
    }
    insertHtmlAtRichCursor(
      `<div style="margin:12px 0;"><a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:9px 18px;background:${esc(bg)};color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">${esc(label)}</a></div>`
    );
    $('#rich-cta-label').value = '';
    $('#rich-cta-url').value = '';
    closeRichDrawers();
    showToast('Styled button inserted');
  });

  // Add / Edit Email submit
  $('#email-editor-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = $('#em-edit-id').value.trim();
    const sender = $('#em-sender').value.trim();
    const senderEmail = $('#em-email').value.trim();
    const subject = $('#em-subject').value.trim();
    const isoDate = $('#em-date').value || getTodayPlainDate();
    const isoTime = $('#em-time').value || getCurrentPlainTime();
    const displayTime = $('#em-display-time').value;
    const { time, dateFull } = formatEmailDateTime(isoDate, isoTime, displayTime);
    const folder = $('#em-folder').value;
    const category = $('#em-category').value;
    const unread = $('#em-unread').checked;
    const starred = $('#em-starred').checked;

    const bodyFormat = currentEditorMode === 'text' ? 'text' : 'html';
    const body =
      currentEditorMode === 'rich'
        ? $('#em-rich-editor').innerHTML.trim()
        : $('#em-body').value.trim();

    const plainCheck = bodyFormat === 'html' ? htmlToPlainText(body) : body;
    const hasMedia = bodyFormat === 'html' && /<img\b/i.test(body);
    if (!plainCheck && !hasMedia) {
      showToast('Please enter an email body before saving');
      if (currentEditorMode === 'rich') $('#em-rich-editor').focus();
      else $('#em-body').focus();
      return;
    }

    const snippet = makeSnippet(body, bodyFormat) || (hasMedia ? '[Photo]' : '');
    const labels = $$('input[name="emLabels"]:checked').map((el) => el.value);
    const attachName = $('#em-attach-name').value.trim();
    const attachSize = $('#em-attach-size').value.trim() || '250 KB';
    const attachments = attachName ? [{ name: attachName, size: attachSize, type: 'doc' }] : [];

    if (editId) {
      const target = data.emails.find((m) => m.id === editId);
      if (target) {
        Object.assign(target, {
          sender,
          senderEmail,
          subject,
          snippet,
          body,
          bodyFormat,
          time,
          dateFull,
          isoDate,
          isoTime,
          folder,
          category,
          unread,
          starred,
          labels,
          attachments,
        });
        showToast(`Updated "${subject}" on mobile screen`);
      }
    } else {
      const palette = ['#1a73e8', '#188038', '#9334e6', '#e37400', '#d93025', '#00838f'];
      const isBinance = /binance/i.test(sender) || /binance/i.test(senderEmail);
      const avatarColor = isBinance ? '#1a73e8' : palette[Math.floor(Math.random() * palette.length)];
      data.emails.unshift({
        id: `em-${Date.now()}`,
        sender,
        senderEmail,
        avatarColor,
        subject,
        snippet,
        body,
        bodyFormat,
        time,
        dateFull,
        isoDate,
        isoTime,
        unread,
        starred,
        important: false,
        category,
        folder,
        labels,
        attachments,
      });
      // Switch phone to the matching folder/category so the user sees it immediately!
      ui.phoneScreen = 'gmail';
      ui.phoneOpenEmailId = null;
      ui.phoneLabelId = null;
      ui.phoneFolder = folder;
      if (folder === 'inbox') ui.phoneCategory = category;
      showToast(`Added email from ${sender} — live on Android screen`);
    }

    sortEmailsNewestFirst(data.emails);
    $('#email-editor-dialog').close();
    persist();
    renderAll();
  });

    $('#btn-em-delete-perm').addEventListener('click', () => {
      const editId = $('#em-edit-id').value.trim();
      if (!editId) return;
      data.emails = data.emails.filter((m) => m.id !== editId);
      if (ui.phoneOpenEmailId === editId) ui.phoneOpenEmailId = null;
      $('#email-editor-dialog').close();
      persist();
      renderAll();
      showToast('Email permanently deleted');
    });
  }

  // Live cross-tab sync between /dashboard and / (main mobile screen)
  window.addEventListener('storage', (ev) => {
    if (ev.key === STORAGE_KEY) {
      data = loadState();
      renderAll();
    }
  });

  // Fallback for <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (ev, dialog) => {
      const r = dialog.getBoundingClientRect();
      return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
    };
    $$('dialog[closedby="any"]').forEach((dialog) => {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (ev) => {
        pressedOutside = outside(ev, dialog);
      });
      dialog.addEventListener('pointerup', (ev) => {
        if (pressedOutside && outside(ev, dialog)) dialog.close();
      });
    });
  }

  // Fallback for focusgroup="toolbar wrap"
  if (!('focusGroup' in HTMLElement.prototype)) {
    $$('[role="toolbar"][focusgroup]').forEach((bar) => {
      const items = $$('button, input, select', bar);
      if (!items.length) return;
      items.forEach((el, i) => (el.tabIndex = i === 0 ? 0 : -1));
      bar.addEventListener('focusin', ({ target }) => {
        if (items.includes(target)) {
          items.forEach((el) => (el.tabIndex = el === target ? 0 : -1));
        }
      });
      bar.addEventListener('keydown', (ev) => {
        const idx = items.indexOf(document.activeElement);
        if (idx === -1) return;
        const rtl = getComputedStyle(bar).direction === 'rtl';
        let next = -1;
        if (ev.key === 'ArrowRight') next = (idx + (rtl ? -1 : 1) + items.length) % items.length;
        else if (ev.key === 'ArrowLeft') next = (idx + (rtl ? 1 : -1) + items.length) % items.length;
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = items.length - 1;
        if (next !== -1) {
          ev.preventDefault();
          items[next].focus();
        }
      });
    });
  }
}

// ================= INIT =================
const urlParams = new URLSearchParams(window.location.search);
if (urlParams.get('email')) {
  ui.phoneScreen = 'gmail';
  ui.phoneOpenEmailId = urlParams.get('email');
} else if (urlParams.get('label')) {
  ui.phoneScreen = 'gmail';
  ui.phoneLabelId = urlParams.get('label');
}

wireEvents();
renderAll();
setInterval(updateAndroidClock, 5000);

// Initial cloud hydration + live cross-device sync polling (every 10s while tab is visible)
pullStateFromCloud({ isInitial: true });
setInterval(() => {
  if (document.visibilityState === 'visible') {
    pullStateFromCloud();
  }
}, 10000);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    pullStateFromCloud();
  }
});
window.addEventListener('focus', () => pullStateFromCloud());
