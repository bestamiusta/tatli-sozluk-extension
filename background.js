const DEFAULT_API = 'https://tatli-sozluk-backend-production.up.railway.app';
const ALARM_NAME = 'tatli-session';
const ALARM_MINUTES = 30;
const EKSI = 'https://eksisozluk.com';
const REQUEST_DELAY_MS = 650;
const TOPIC_LIMIT = 10;
const MAX_PAGES_PER_TOPIC = 100;
/** Cap şükela crawl — evergreen topics can report 20k+ nice pages. */
const MAX_NICE_PAGES = 25;
const MAX_DAILY_NICE_PAGES = 10;
const MAX_CHRONO_PAGES = 30;
const ENTRIES_PER_PAGE = 10;

let lastRequestAt = 0;
let syncRunning = false;

async function getSettings() {
  const data = await chrome.storage.local.get({
    apiBaseUrl: DEFAULT_API,
    adminToken: '',
    lastSyncAt: null,
    lastSyncOk: null,
    lastSyncError: null,
    syncProgress: null,
  });
  return {
    apiBaseUrl: String(data.apiBaseUrl || DEFAULT_API).replace(/\/$/, ''),
    adminToken: String(data.adminToken || ''),
    lastSyncAt: data.lastSyncAt,
    lastSyncOk: data.lastSyncOk,
    lastSyncError: data.lastSyncError,
    syncProgress: data.syncProgress,
  };
}

async function setLastSync({ ok, error }) {
  await chrome.storage.local.set({
    lastSyncAt: new Date().toISOString(),
    lastSyncOk: ok,
    lastSyncError: error || null,
  });
}

async function setProgress(progress) {
  const payload = progress
    ? { ...progress, updatedAt: new Date().toISOString() }
    : null;
  await chrome.storage.local.set({ syncProgress: payload });
}

const ACTIVE_PHASES = new Set(['gundem', 'agenda', 'topic']);

/** MV3 SW restart mid-sync leaves phase=topic in storage while syncRunning is false. */
async function resolveProgress() {
  const { syncProgress } = await chrome.storage.local.get({ syncProgress: null });
  if (syncRunning) return syncProgress;
  if (!syncProgress?.phase || !ACTIVE_PHASES.has(syncProgress.phase)) return syncProgress;

  const stuckMsg = syncProgress.message
    ? `Önceki sync yarıda kaldı (${syncProgress.message}). Tekrar senkronize edin.`
    : 'Önceki sync yarıda kaldı (arka plan durdu). Tekrar senkronize edin.';
  const cleared = {
    phase: 'error',
    message: stuckMsg,
    topic: syncProgress.topic || 0,
    total: syncProgress.total || 0,
    updatedAt: new Date().toISOString(),
  };
  await chrome.storage.local.set({
    syncProgress: cleared,
    lastSyncAt: new Date().toISOString(),
    lastSyncOk: false,
    lastSyncError: stuckMsg,
  });
  return cleared;
}

async function resetSyncState() {
  syncRunning = false;
  globalThis.__tatliSync = null;
  await chrome.storage.local.set({
    syncProgress: {
      phase: 'error',
      message: 'Sync sıfırlandı.',
      topic: 0,
      total: 0,
      updatedAt: new Date().toISOString(),
    },
  });
  return { ok: true };
}

async function cookieCount() {
  return (await chrome.cookies.getAll({ domain: 'eksisozluk.com' })).length;
}

async function fetchStatus(settings) {
  const res = await fetch(`${settings.apiBaseUrl}/api/status`);
  if (!res.ok) throw new Error(`Status HTTP ${res.status}`);
  return res.json();
}

async function adminFetch(settings, path, body) {
  const res = await fetch(`${settings.apiBaseUrl}${path}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-admin-token': settings.adminToken,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `API HTTP ${res.status}`);
  return data;
}

/**
 * @param {string} path
 * @param {{ allowNotFound?: boolean }} [opts]
 * @returns {Promise<string|null>} null when allowNotFound and HTTP 404
 */
async function politeEksiFetch(path, opts = {}) {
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

  // Past-last-page requests often 404; treat as end of pagination, not a hard failure.
  if (res.status === 404) {
    if (opts.allowNotFound) return null;
    throw new Error(`Başlık bulunamadı (HTTP 404): ${path}`);
  }

  if (!res.ok || /lütfen bekleyiniz/i.test(html.slice(0, 2000))) {
    const hint =
      res.status === 403 || /lütfen bekleyiniz/i.test(html.slice(0, 2000))
        ? ' — siteyi açıp challenge’ı geçin, sonra tekrar deneyin'
        : '';
    throw new Error(`eksisozluk.com erişimi reddetti (HTTP ${res.status})${hint}`);
  }
  return html;
}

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
    const title = stripTags(inner.replace(/<small[\s\S]*?<\/small>/i, '')).trim();
    seen.add(slug);
    topics.push({
      slug,
      title: title || slug,
      url: `${EKSI}/${slug}`,
      entryCount: Number.isFinite(entryCount) ? entryCount : null,
      rank: topics.length + 1,
    });
    if (topics.length >= limit) break;
  }
  return topics;
}

function parsePageCount(html) {
  const attr = html.match(/data-pagecount=["']?(\d+)/i) || html.match(/data-page-count=["']?(\d+)/i);
  if (attr) return Math.max(1, parseInt(attr[1], 10));
  let max = 1;
  for (const m of html.matchAll(/[?&]p=(\d+)/g)) max = Math.max(max, parseInt(m[1], 10));
  const pager = html.match(/class="[^"]*pager[^"]*"[\s\S]{0,8000}/i);
  if (pager) {
    for (const m of pager[0].matchAll(/>\s*(\d{1,4})\s*</g)) max = Math.max(max, parseInt(m[1], 10));
  }
  return Math.max(1, max);
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCodePoint(parseInt(d, 10));
      } catch {
        return '';
      }
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function stripTags(s) {
  return decodeHtmlEntities(
    String(s || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+\n/g, '\n')
      .trim()
  );
}

/** Keep br/links/emphasis from Ekşi .content HTML. */
function sanitizeContentHtml(html) {
  let s = String(html || '');
  if (!s.trim()) return '';
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, '');
  s = s.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/<\/?(div|p|span)[^>]*>/gi, (m) => (/^<\//.test(m) ? '<br>' : ''));
  s = s.replace(/<br\s*\/?>/gi, '<br>');

  const links = [];
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, text) => {
    let href = ((attrs.match(/href\s*=\s*["']([^"']*)["']/i) || [])[1] || '').trim();
    href = decodeHtmlEntities(href);
    if (href.startsWith('//')) href = `https:${href}`;
    if (href.startsWith('/')) href = `https://eksisozluk.com${href}`;
    if (!/^https?:\/\//i.test(href)) return stripTags(text);
    try {
      const u = new URL(href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return stripTags(text);
      href = u.toString();
    } catch {
      return stripTags(text);
    }
    const label = stripTags(text) || href;
    const idx = links.length;
    links.push(
      `<a href="${href.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer nofollow">${label
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')}</a>`
    );
    return `\0LINK${idx}\0`;
  });

  s = s.replace(/<\/?(b|strong|i|em|u)\b[^>]*>/gi, (m) => {
    const name = (m.match(/\/?(b|strong|i|em|u)/i) || [])[1]?.toLowerCase();
    if (!name) return '';
    return m.startsWith('</') ? `</${name}>` : `<${name}>`;
  });
  s = s.replace(/<(?!\/?(?:br|b|strong|i|em|u)\b)[^>]+>/gi, '');
  s = s.replace(/\0LINK(\d+)\0/g, (_, i) => links[Number(i)] || '');
  s = s.replace(/(?:<br>\s*){3,}/gi, '<br><br>');
  s = s.replace(/^(?:<br>)+|(?:<br>)+$/gi, '');
  return s.trim();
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
      author: stripTags(author),
      favCount,
      content: sanitizeContentHtml(contentHtml),
      date,
    });
  }
  return entries;
}

/**
 * Paginate a topic mode. Order of returned entries = Ekşi page order (şükela score).
 * @param {'nice'|'dailynice'|null} mode
 * @param {number} maxPages
 */
async function fetchTopicModePages(slug, mode, agendaEntryCount, maxPages = MAX_PAGES_PER_TOPIC) {
  const q = mode ? `?a=${mode}` : '';
  const first = await politeEksiFetch(`/${encodeURI(slug)}${q}`);
  const hasPagerAttr = /data-pagecount=["']?\d+/i.test(first) || /data-page-count=["']?\d+/i.test(first);
  const fromPager = parsePageCount(first);
  const fromAgenda =
    !mode && Number.isFinite(agendaEntryCount) && agendaEntryCount > 0
      ? Math.ceil(agendaEntryCount / ENTRIES_PER_PAGE)
      : 1;
  // Prefer real pager; never trust huge nice pagecounts without a hard cap.
  let targetPages = Math.min(hasPagerAttr ? fromPager : Math.max(fromPager, fromAgenda, 1), maxPages);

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
    const path = mode ? `/${encodeURI(slug)}?a=${mode}&p=${p}` : `/${encodeURI(slug)}?p=${p}`;
    const html = await politeEksiFetch(path, { allowNotFound: true });
    if (html == null) {
      targetPages = p - 1;
      break;
    }
    const pageEntries = parseEntriesFromHtml(html);
    if (!pageEntries.length) {
      targetPages = p - 1;
      break;
    }
    add(pageEntries);
    if (!hasPagerAttr && p === targetPages && pageEntries.length >= ENTRIES_PER_PAGE && targetPages < maxPages) {
      targetPages = Math.min(targetPages + 1, maxPages);
    }
  }

  return { entries, pageCount: Math.max(1, targetPages) };
}

/**
 * Ekşi şükela: server-side vote score (≠ favori).
 * Preserve ?a=nice / ?a=dailynice order via niceRank / dailyNiceRank.
 */
async function fetchTopicAllPages(slug, agendaEntryCount) {
  const byId = new Map();
  let pageCount = 1;

  const upsert = (e, patch) => {
    if (!e?.entryId) return;
    const prev = byId.get(e.entryId) || {
      entryId: e.entryId,
      author: e.author,
      favCount: e.favCount,
      content: e.content,
      date: e.date,
      niceRank: null,
      dailyNiceRank: null,
    };
    byId.set(e.entryId, {
      ...prev,
      author: e.author || prev.author,
      favCount: Math.max(prev.favCount || 0, e.favCount || 0),
      content: e.content || prev.content,
      date: e.date || prev.date,
      ...patch,
    });
  };

  // 1) Şükela tümü — Ekşi'nin kendi sırası
  try {
    const nice = await fetchTopicModePages(slug, 'nice', agendaEntryCount, MAX_NICE_PAGES);
    pageCount = Math.max(pageCount, nice.pageCount);
    nice.entries.forEach((e, i) => upsert(e, { niceRank: i + 1 }));
  } catch (err) {
    console.warn('[tatli] nice fetch failed', slug, err.message);
  }

  // 2) Şükela son 24 saat
  try {
    const daily = await fetchTopicModePages(slug, 'dailynice', agendaEntryCount, MAX_DAILY_NICE_PAGES);
    pageCount = Math.max(pageCount, daily.pageCount);
    daily.entries.forEach((e, i) => upsert(e, { dailyNiceRank: i + 1 }));
  } catch (err) {
    console.warn('[tatli] dailynice fetch failed', slug, err.message);
  }

  // 3) Kronolojik (şükelasız) — son sayfalardan geriye (yeniler)
  try {
    const chrono = await fetchChronologicalRecent(slug, agendaEntryCount, MAX_CHRONO_PAGES);
    pageCount = Math.max(pageCount, chrono.pageCount);
    chrono.entries.forEach((e) => upsert(e, {}));
  } catch (err) {
    console.warn('[tatli] chrono fetch failed', slug, err.message);
  }

  if (!byId.size) throw new Error('Entry okunamadı (şükela/kronolojik boş)');

  const rankOrInf = (n) => (n == null || n <= 0 ? Number.POSITIVE_INFINITY : n);
  const entries = [...byId.values()].sort(
    (a, b) =>
      rankOrInf(a.niceRank) - rankOrInf(b.niceRank) ||
      rankOrInf(a.dailyNiceRank) - rankOrInf(b.dailyNiceRank) ||
      String(b.entryId).localeCompare(String(a.entryId))
  );
  return { entries, pageCount };
}

/** Bare /slug often lands on last page (newest). Walk backward for recent chrono. */
async function fetchChronologicalRecent(slug, agendaEntryCount, maxPages) {
  const first = await politeEksiFetch(`/${encodeURI(slug)}`);
  const totalFromPager = parsePageCount(first);
  const currentMatch = first.match(/data-currentpage=["']?(\d+)/i);
  const currentPage = currentMatch ? parseInt(currentMatch[1], 10) : totalFromPager;
  const fromAgenda =
    Number.isFinite(agendaEntryCount) && agendaEntryCount > 0
      ? Math.ceil(agendaEntryCount / ENTRIES_PER_PAGE)
      : 1;
  const totalPages = Math.max(totalFromPager, currentPage, fromAgenda, 1);
  const start = Math.max(1, totalPages - maxPages + 1);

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

  for (let p = totalPages; p >= start; p--) {
    if (p === currentPage) continue;
    const html = await politeEksiFetch(`/${encodeURI(slug)}?p=${p}`, { allowNotFound: true });
    if (html == null) continue;
    add(parseEntriesFromHtml(html));
  }

  return { entries, pageCount: Math.min(maxPages, totalPages) };
}

async function runSyncJob() {
  if (syncRunning) return { skipped: true, reason: 'already-running' };
  syncRunning = true;
  const settings = await getSettings();
  let totalEntries = 0;
  let totalPages = 0;

  try {
    if (!settings.adminToken) throw new Error('Options’ta ADMIN_TOKEN kaydedin');
    if ((await cookieCount()) === 0) throw new Error('Ekşi cookie yok — eksisozluk.com’u bu tarayıcıda açın');

    await setProgress({ phase: 'gundem', message: 'Gündem listesi alınıyor…', topic: 0, total: TOPIC_LIMIT });
    const agendaHtml = await politeEksiFetch('/basliklar/gundem');
    const topics = extractTopics(agendaHtml, TOPIC_LIMIT);
    if (!topics.length) throw new Error('Gündem listesi okunamadı');

    await setProgress({ phase: 'agenda', message: 'Gündem sıralaması kaydediliyor…', topic: 0, total: topics.length });
    await adminFetch(settings, '/api/agenda', { topics });

    const skipped = [];
    for (let i = 0; i < topics.length; i++) {
      const t = topics[i];
      const pagesHint = t.entryCount ? Math.ceil(t.entryCount / ENTRIES_PER_PAGE) : '?';
      await setProgress({
        phase: 'topic',
        message: `${i + 1}/${topics.length}: ${t.title} (~${pagesHint} sayfa)`,
        topic: i + 1,
        total: topics.length,
        slug: t.slug,
      });
      try {
        const { entries, pageCount } = await fetchTopicAllPages(t.slug, t.entryCount);
        await adminFetch(settings, '/api/ingest-topic', {
          ...t,
          entries,
          pageCount,
          inAgenda: true,
        });
        totalEntries += entries.length;
        totalPages += pageCount;
      } catch (topicErr) {
        // Don't abort the whole sync for one bad/missing topic
        skipped.push(`${t.slug}: ${topicErr.message}`);
        console.warn('[tatli] topic skip', t.slug, topicErr.message);
      }
    }

    const skipNote = skipped.length ? ` (${skipped.length} başlık atlandı)` : '';
    await setProgress({
      phase: 'done',
      message: `Tamam: ${totalEntries} entry / ${totalPages} sayfa${skipNote}`,
      topic: topics.length,
      total: topics.length,
      skipped,
    });
    await setLastSync({
      ok: true,
      error: skipped.length ? `Kısmi: ${skipped.slice(0, 2).join(' | ')}` : null,
    });
    return { ok: true, totalEntries, totalPages, topicCount: topics.length, skipped };
  } catch (e) {
    await setLastSync({ ok: false, error: e.message });
    await setProgress({ phase: 'error', message: e.message, topic: 0, total: 0 });
    throw e;
  } finally {
    syncRunning = false;
  }
}

async function startSync() {
  if (syncRunning) return { started: false, reason: 'already-running' };
  // Fire-and-forget so popup can close; SW keeps working while fetches run.
  const promise = runSyncJob().catch((e) => {
    console.warn('[tatli] sync failed', e.message);
  });
  // Keep a reference so Chromium is less likely to GC mid-flight
  globalThis.__tatliSync = promise;
  return { started: true };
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
  if (status.sessionConfigured && status.sessionHealthy) return { skipped: true, reason: 'healthy', status };
  return startSync();
}

async function getState() {
  const syncProgress = await resolveProgress();
  const settings = await getSettings();
  let status = null;
  let statusError = null;
  try {
    status = await fetchStatus(settings);
  } catch (e) {
    statusError = e.message;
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
    syncRunning,
    syncProgress,
  };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_MINUTES });
  resolveProgress().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_MINUTES });
  resolveProgress().catch(() => {});
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  checkAndSync().catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'GET_STATE') return getState();
    if (msg?.type === 'SYNC') return { ok: true, result: await startSync() };
    if (msg?.type === 'SYNC_WAIT') return { ok: true, result: await runSyncJob() };
    if (msg?.type === 'CHECK_AND_SYNC') return { ok: true, result: await checkAndSync() };
    if (msg?.type === 'RESET_SYNC') return resetSyncState();
    throw new Error('Bilinmeyen mesaj');
  })()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});
