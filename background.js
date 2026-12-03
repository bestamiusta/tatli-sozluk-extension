const DEFAULT_API = 'https://tatli-sozluk-backend-production.up.railway.app';
const ALARM_NAME = 'tatli-session';
const ALARM_MINUTES = 30;
const EKSI = 'https://eksisozluk.com';
const REQUEST_DELAY_MS = 700;
const TOPIC_LIMIT = 10;
const MAX_PAGES_PER_TOPIC = 100;
const ENTRIES_PER_PAGE = 10;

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

/** @returns {{ slug: string, entryCount: number|null }[]} */
function extractTopics(agendaHtml, limit) {
  const listMatch = agendaHtml.match(/<ul[^>]*class="[^"]*topic-list[^"]*"[^>]*>([\s\S]*?)<\/ul>/i);
  const block = listMatch ? listMatch[1] : agendaHtml;
  const topics = [];
  const seen = new Set();
  for (const m of block.matchAll(/<a\b([^>]*)href="\/([^"?]+)(?:\?[^"]*)?"([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const slug = m[2];
    if (!slug || seen.has(slug)) continue;
    if (slug.startsWith('basliklar/') || slug.startsWith('entry/') || slug.includes('/')) continue;
    const inner = m[4];
    const countMatch = inner.match(/<small[^>]*>\s*([\d.]+)\s*<\/small>/i);
    const entryCount = countMatch ? parseInt(String(countMatch[1]).replace(/\D/g, ''), 10) : null;
    seen.add(slug);
    topics.push({ slug, entryCount: Number.isFinite(entryCount) ? entryCount : null });
    if (topics.length >= limit) break;
  }
  return topics;
}

function parsePageCount(html) {
  const attr = html.match(/data-pagecount=["']?(\d+)/i) || html.match(/data-page-count=["']?(\d+)/i);
  if (attr) return Math.max(1, parseInt(attr[1], 10));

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
  return Math.max(1, max);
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

/**
 * Fetch ALL chronological pages of a topic (not just a=nice first page).
 * Page count = max(data-pagecount, ceil(agendaEntryCount/10)), then stop early on empty page.
 */
async function fetchTopicAllPages(slug, agendaEntryCount) {
  const first = await politeEksiFetch(`/${slug}`);
  const fromPager = parsePageCount(first);
  const fromAgenda =
    Number.isFinite(agendaEntryCount) && agendaEntryCount > 0
      ? Math.ceil(agendaEntryCount / ENTRIES_PER_PAGE)
      : 1;
  let targetPages = Math.min(Math.max(fromPager, fromAgenda, 1), MAX_PAGES_PER_TOPIC);

  const entries = [];
  const seen = new Set();
  const add = (list) => {
    for (const e of list) {
      if (!e.entryId || seen.has(e.entryId)) continue;
      seen.add(e.entryId);
      entries.push(e);
    }
  };
  add(parseEntriesFromHtml(first));

  for (let p = 2; p <= targetPages; p++) {
    const html = await politeEksiFetch(`/${slug}?p=${p}`);
    const pageEntries = parseEntriesFromHtml(html);
    if (!pageEntries.length) {
      targetPages = p - 1;
      break;
    }
    add(pageEntries);
    // If pager lied low but agenda said more, keep going until empty
    if (p === targetPages && pageEntries.length >= ENTRIES_PER_PAGE && targetPages < MAX_PAGES_PER_TOPIC) {
      // peek one more if last page was full
      targetPages = Math.min(targetPages + 1, MAX_PAGES_PER_TOPIC);
    }
  }

  return {
    slug,
    entries,
    pageCount: Math.max(1, targetPages),
    mode: 'all',
  };
}

async function fetchAgendaPages(onProgress) {
  const agendaHtml = await politeEksiFetch('/basliklar/gundem');
  const topics = extractTopics(agendaHtml, TOPIC_LIMIT);
  if (!topics.length) throw new Error('Gündem listesi okunamadı — Ekşi’de giriş yapıp sayfayı yenileyin');

  const topicPages = [];
  for (let i = 0; i < topics.length; i++) {
    const t = topics[i];
    if (onProgress) onProgress({ topic: i + 1, total: topics.length, slug: t.slug, entryCount: t.entryCount });
    topicPages.push(await fetchTopicAllPages(t.slug, t.entryCount));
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

  const totalEntries = pages.topicPages.reduce((s, t) => s + (t.entries?.length || 0), 0);
  const totalPages = pages.topicPages.reduce((s, t) => s + (t.pageCount || 0), 0);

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
    return { ...body, warning: err, totalEntries, totalPages };
  }

  await setLastSync({ ok: true, error: null });
  return { ...body, totalEntries, totalPages };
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
