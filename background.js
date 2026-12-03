const DEFAULT_API = 'https://tatli-sozluk-backend-production.up.railway.app';
const ALARM_NAME = 'tatli-session';
const ALARM_MINUTES = 30;
const EKSI = 'https://eksisozluk.com';
const REQUEST_DELAY_MS = 800;
const TOPIC_LIMIT = 10;
const MAX_PAGES_PER_TOPIC = 100;
// şukela (tümü). dailynice = son ~24 saat site algoritması.
const SUKELA_MODE = 'nice';

let lastRequestAt = 0;

async function getSettings() {
  const data = await chrome.storage.local.get({
    apiBaseUrl: DEFAULT_API,
    adminToken: '',
    lastSyncAt: null,
    lastSyncOk: null,
    lastSyncError: null,
  });
  return {
    apiBaseUrl: String(data.apiBaseUrl || DEFAULT_API).replace(/\/$/, ''),
    adminToken: String(data.adminToken || ''),
    lastSyncAt: data.lastSyncAt,
    lastSyncOk: data.lastSyncOk,
    lastSyncError: data.lastSyncError,
  };
}

async function setLastSync({ ok, error }) {
  await chrome.storage.local.set({
    lastSyncAt: new Date().toISOString(),
    lastSyncOk: ok,
    lastSyncError: error || null,
  });
}

async function cookieCount() {
  const cookies = await chrome.cookies.getAll({ domain: 'eksisozluk.com' });
  return cookies.length;
}

async function fetchStatus(settings) {
  const res = await fetch(`${settings.apiBaseUrl}/api/status`);
  if (!res.ok) throw new Error(`Status HTTP ${res.status}`);
  return res.json();
}

async function politeEksiFetch(path) {
  const wait = lastRequestAt + REQUEST_DELAY_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();

  const res = await fetch(`${EKSI}${path}`, {
    credentials: 'include',
    redirect: 'follow',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    },
  });
  const html = await res.text();
  if (!res.ok || /lütfen bekleyiniz/i.test(html.slice(0, 2000))) {
    throw new Error(`eksisozluk.com erişimi reddetti (HTTP ${res.status}) — siteyi bu tarayıcıda açıp challenge’ı geçin`);
  }
  return html;
}

function extractTopicSlugs(agendaHtml, limit) {
  const listMatch = agendaHtml.match(/<ul[^>]*class="[^"]*topic-list[^"]*"[^>]*>([\s\S]*?)<\/ul>/i);
  const block = listMatch ? listMatch[1] : agendaHtml;
  const slugs = [];
  const seen = new Set();
  for (const m of block.matchAll(/href="\/([^"?]+)(?:\?[^"]*)?"/gi)) {
    const slug = m[1];
    if (!slug || seen.has(slug)) continue;
    if (slug.startsWith('basliklar/') || slug.startsWith('entry/') || slug.includes('/')) continue;
    seen.add(slug);
    slugs.push(slug);
    if (slugs.length >= limit) break;
  }
  return slugs;
}

function parsePageCount(html) {
  const attr = html.match(/data-pagecount=["']?(\d+)/i) || html.match(/data-page-count=["']?(\d+)/i);
  if (attr) return Math.min(Math.max(1, parseInt(attr[1], 10)), MAX_PAGES_PER_TOPIC);

  let max = 1;
  for (const m of html.matchAll(/[?&]p=(\d+)/g)) {
    max = Math.max(max, parseInt(m[1], 10));
  }
  const pager = html.match(/class="[^"]*pager[^"]*"[\s\S]{0,8000}/i);
  if (pager) {
    for (const m of pager[0].matchAll(/>\s*(\d{1,4})\s*</g)) {
      max = Math.max(max, parseInt(m[1], 10));
    }
  }
  return Math.min(Math.max(1, max), MAX_PAGES_PER_TOPIC);
}

function stripTags(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+\n/g, '\n')
    .trim();
}

function parseEntriesFromHtml(html) {
  const entries = [];
  const blockMatch = html.match(/<ul[^>]*id=["']entry-item-list["'][^>]*>([\s\S]*?)<\/ul>/i);
  const block = blockMatch ? blockMatch[1] : html;
  for (const m of block.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/gi)) {
    const attrs = m[1];
    const inner = m[2];
    const id = (attrs.match(/data-id=["']([^"']+)["']/i) || [])[1];
    if (!id) continue;
    const author = (attrs.match(/data-author=["']([^"']*)["']/i) || [])[1] || '';
    const favCount = parseInt((attrs.match(/data-favorite-count=["']([^"']*)["']/i) || [])[1], 10) || 0;
    const contentHtml = (inner.match(/class=["'][^"']*content[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '';
    const date = stripTags((inner.match(/class=["'][^"']*entry-date[^"']*["'][^>]*>([\s\S]*?)<\//i) || [])[1] || '');
    entries.push({
      entryId: id,
      author,
      favCount,
      content: stripTags(contentHtml),
      date,
    });
  }
  return entries;
}

async function fetchModePages(slug, mode) {
  const path = `/${slug}?a=${mode}`;
  const first = await politeEksiFetch(path);
  let pageCount = parsePageCount(first);
  const entries = parseEntriesFromHtml(first);
  const seen = new Set(entries.map((e) => e.entryId));

  // If pager missing, probe forward until an empty page
  const knownCount = pageCount > 1;
  const limit = knownCount ? pageCount : MAX_PAGES_PER_TOPIC;

  for (let p = 2; p <= limit; p++) {
    const html = await politeEksiFetch(`/${slug}?a=${mode}&p=${p}`);
    const pageEntries = parseEntriesFromHtml(html);
    if (!pageEntries.length) {
      pageCount = p - 1;
      break;
    }
    for (const e of pageEntries) {
      if (seen.has(e.entryId)) continue;
      seen.add(e.entryId);
      entries.push(e);
    }
    if (!knownCount && pageEntries.length < 3) {
      // likely last page
      pageCount = p;
      break;
    }
    pageCount = Math.max(pageCount, p);
  }

  return { entries, pageCount: Math.max(1, pageCount) };
}

async function fetchTopicSukela(slug) {
  // Full şukela archive for the topic
  const nice = await fetchModePages(slug, SUKELA_MODE);
  return {
    slug,
    entries: nice.entries,
    pageCount: nice.pageCount,
    mode: SUKELA_MODE,
  };
}

async function fetchAgendaPages() {
  const agendaHtml = await politeEksiFetch('/basliklar/gundem');
  const slugs = extractTopicSlugs(agendaHtml, TOPIC_LIMIT);
  if (!slugs.length) throw new Error('Gündem listesi okunamadı — Ekşi’de giriş yapıp sayfayı yenileyin');

  const topicPages = [];
  for (const slug of slugs) {
    topicPages.push(await fetchTopicSukela(slug));
  }
  return { agendaHtml, topicPages };
}

async function syncSession() {
  const settings = await getSettings();
  if (!settings.adminToken) {
    const err = 'Options’ta ADMIN_TOKEN kaydedin';
    await setLastSync({ ok: false, error: err });
    throw new Error(err);
  }

  if ((await cookieCount()) === 0) {
    const err = 'Ekşi cookie bulunamadı — eksisozluk.com’u bu tarayıcıda açın';
    await setLastSync({ ok: false, error: err });
    throw new Error(err);
  }

  let pages;
  try {
    pages = await fetchAgendaPages();
  } catch (e) {
    await setLastSync({ ok: false, error: e.message });
    throw e;
  }

  const res = await fetch(`${settings.apiBaseUrl}/api/ingest`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-admin-token': settings.adminToken,
    },
    body: JSON.stringify(pages),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = body.error || `Ingest HTTP ${res.status}`;
    await setLastSync({ ok: false, error: err });
    throw new Error(err);
  }

  const refreshFailed = body.refresh && body.refresh.ok === false;
  if (refreshFailed) {
    const err = body.refresh.error || 'Ingest başarısız';
    await setLastSync({ ok: false, error: err });
    return { ...body, warning: err };
  }

  await setLastSync({ ok: true, error: null });
  return body;
}

async function checkAndSync() {
  const settings = await getSettings();
  if (!settings.adminToken) return { skipped: true, reason: 'no-token' };

  let status;
  try {
    status = await fetchStatus(settings);
  } catch (e) {
    return { skipped: true, reason: e.message };
  }

  const needsSync = !status.sessionConfigured || !status.sessionHealthy;
  if (!needsSync) return { skipped: true, reason: 'healthy', status };

  const result = await syncSession();
  return { skipped: false, result, statusBefore: status };
}

async function getState() {
  const settings = await getSettings();
  let status = null;
  let statusError = null;
  if (settings.adminToken || settings.apiBaseUrl) {
    try {
      status = await fetchStatus(settings);
    } catch (e) {
      statusError = e.message;
    }
  }
  return {
    settings: {
      apiBaseUrl: settings.apiBaseUrl,
      hasToken: Boolean(settings.adminToken),
      lastSyncAt: settings.lastSyncAt,
      lastSyncOk: settings.lastSyncOk,
      lastSyncError: settings.lastSyncError,
    },
    status,
    statusError,
    cookieCount: await cookieCount(),
  };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_MINUTES });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_MINUTES });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  checkAndSync().catch((e) => console.warn('[tatli] alarm sync failed', e.message));
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'GET_STATE') return getState();
    if (msg?.type === 'SYNC') return { ok: true, result: await syncSession() };
    if (msg?.type === 'CHECK_AND_SYNC') return { ok: true, result: await checkAndSync() };
    throw new Error('Bilinmeyen mesaj');
  })()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});
