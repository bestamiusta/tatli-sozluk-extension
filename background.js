const DEFAULT_API = 'https://tatli-sozluk-backend-production.up.railway.app';
const ALARM_AGENDA = 'tatli-agenda';
const ALARM_SESSION = 'tatli-session';
const EKSI = 'https://eksisozluk.com';
const REQUEST_DELAY_MS = 700;
const TOPIC_LIMIT = 20;
const MAX_PAGES_PER_TOPIC = 100;
const MAX_NICE_PAGES = 25;
const MAX_DAILY_NICE_PAGES = 10;
const MAX_CHRONO_PAGES = 30;
const MAX_LIGHT_CHRONO_PAGES = 5;
const MAX_LIGHT_DAILY_PAGES = 5;
const ENTRIES_PER_PAGE = 10;
const DEFAULT_AGENDA_MINUTES = 1;
const DEFAULT_PARALLEL = 2;
const STALE_TOPIC_MS = 12 * 60 * 1000;
const FULL_REFRESH_MS = 6 * 60 * 60 * 1000;

let lastRequestAt = 0;
let syncRunning = false; // manual full sync OR live tick

async function getSettings() {
  const data = await chrome.storage.local.get({
    apiBaseUrl: DEFAULT_API,
    adminToken: '',
    lastSyncAt: null,
    lastSyncOk: null,
    lastSyncError: null,
    syncProgress: null,
    agendaMinutes: DEFAULT_AGENDA_MINUTES,
    maxParallel: DEFAULT_PARALLEL,
    agendaSnapshot: null,
    topicFetchMeta: {},
    topicQueue: [],
    topicQueueActive: [],
  });
  return {
    apiBaseUrl: String(data.apiBaseUrl || DEFAULT_API).replace(/\/$/, ''),
    adminToken: String(data.adminToken || ''),
    lastSyncAt: data.lastSyncAt,
    lastSyncOk: data.lastSyncOk,
    lastSyncError: data.lastSyncError,
    syncProgress: data.syncProgress,
    agendaMinutes: Math.max(1, Math.min(30, parseInt(data.agendaMinutes, 10) || DEFAULT_AGENDA_MINUTES)),
    maxParallel: Math.max(1, Math.min(3, parseInt(data.maxParallel, 10) || DEFAULT_PARALLEL)),
    agendaSnapshot: data.agendaSnapshot || null,
    topicFetchMeta: data.topicFetchMeta && typeof data.topicFetchMeta === 'object' ? data.topicFetchMeta : {},
    topicQueue: Array.isArray(data.topicQueue) ? data.topicQueue : [],
    topicQueueActive: Array.isArray(data.topicQueueActive) ? data.topicQueueActive : [],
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
  const payload = progress ? { ...progress, updatedAt: new Date().toISOString() } : null;
  await chrome.storage.local.set({ syncProgress: payload });
}

const ACTIVE_PHASES = new Set(['gundem', 'agenda', 'topic', 'queue']);

async function resolveProgress() {
  const { syncProgress, topicQueue } = await chrome.storage.local.get({ syncProgress: null, topicQueue: [] });
  if (syncRunning) return syncProgress;
  if (!syncProgress?.phase || !ACTIVE_PHASES.has(syncProgress.phase)) return syncProgress;

  const qLen = Array.isArray(topicQueue) ? topicQueue.length : 0;
  const stuckMsg = qLen
    ? `Önceki sync yarıda kaldı; kuyrukta ${qLen} iş var — otomatik denenecek.`
    : syncProgress.message
      ? `Önceki sync yarıda kaldı (${syncProgress.message}).`
      : 'Önceki sync yarıda kaldı (arka plan durdu).';
  const cleared = {
    phase: qLen ? 'done' : 'error',
    message: stuckMsg,
    topic: syncProgress.topic || 0,
    total: syncProgress.total || 0,
    updatedAt: new Date().toISOString(),
  };
  await chrome.storage.local.set({
    syncProgress: cleared,
    lastSyncAt: new Date().toISOString(),
    // Queue left ⇒ not a hard failure; next tick / drain will continue.
    lastSyncOk: qLen > 0 ? true : false,
    lastSyncError: qLen > 0 ? null : stuckMsg,
  });
  return cleared;
}

async function resetSyncState() {
  syncRunning = false;
  globalThis.__tatliSync = null;
  await chrome.storage.local.set({
    topicQueue: [],
    topicQueueActive: [],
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

async function ensureAlarms(settings) {
  const mins = settings?.agendaMinutes || DEFAULT_AGENDA_MINUTES;
  await chrome.alarms.create(ALARM_AGENDA, { periodInMinutes: mins });
  await chrome.alarms.create(ALARM_SESSION, { periodInMinutes: Math.max(5, mins * 5) });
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
 * @returns {Promise<string|null>}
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

async function fetchTopicModePages(slug, mode, agendaEntryCount, maxPages = MAX_PAGES_PER_TOPIC) {
  const q = mode ? `?a=${mode}` : '';
  const first = await politeEksiFetch(`/${encodeURI(slug)}${q}`);
  const hasPagerAttr = /data-pagecount=["']?\d+/i.test(first) || /data-page-count=["']?\d+/i.test(first);
  const fromPager = parsePageCount(first);
  const fromAgenda =
    !mode && Number.isFinite(agendaEntryCount) && agendaEntryCount > 0
      ? Math.ceil(agendaEntryCount / ENTRIES_PER_PAGE)
      : 1;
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

function upsertEntryMap(byId, e, patch) {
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
}

/** Full şükela + chrono crawl (manual / new topic). */
async function fetchTopicFull(slug, agendaEntryCount) {
  const byId = new Map();
  let pageCount = 1;

  try {
    const nice = await fetchTopicModePages(slug, 'nice', agendaEntryCount, MAX_NICE_PAGES);
    pageCount = Math.max(pageCount, nice.pageCount);
    nice.entries.forEach((e, i) => upsertEntryMap(byId, e, { niceRank: i + 1 }));
  } catch (err) {
    console.warn('[tatli] nice fetch failed', slug, err.message);
  }

  try {
    const daily = await fetchTopicModePages(slug, 'dailynice', agendaEntryCount, MAX_DAILY_NICE_PAGES);
    pageCount = Math.max(pageCount, daily.pageCount);
    daily.entries.forEach((e, i) => upsertEntryMap(byId, e, { dailyNiceRank: i + 1 }));
  } catch (err) {
    console.warn('[tatli] dailynice fetch failed', slug, err.message);
  }

  try {
    const chrono = await fetchChronologicalRecent(slug, agendaEntryCount, MAX_CHRONO_PAGES);
    pageCount = Math.max(pageCount, chrono.pageCount);
    chrono.entries.forEach((e) => upsertEntryMap(byId, e, {}));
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

/** Light live refresh: dailynice + recent chrono (merge on server). */
async function fetchTopicLight(slug, agendaEntryCount) {
  const byId = new Map();
  let pageCount = 1;

  try {
    const daily = await fetchTopicModePages(slug, 'dailynice', agendaEntryCount, MAX_LIGHT_DAILY_PAGES);
    pageCount = Math.max(pageCount, daily.pageCount);
    daily.entries.forEach((e, i) => upsertEntryMap(byId, e, { dailyNiceRank: i + 1 }));
  } catch (err) {
    console.warn('[tatli] light dailynice failed', slug, err.message);
  }

  try {
    const chrono = await fetchChronologicalRecent(slug, agendaEntryCount, MAX_LIGHT_CHRONO_PAGES);
    pageCount = Math.max(pageCount, chrono.pageCount);
    chrono.entries.forEach((e) => upsertEntryMap(byId, e, {}));
  } catch (err) {
    console.warn('[tatli] light chrono failed', slug, err.message);
  }

  if (!byId.size) throw new Error('Entry okunamadı (light)');
  return { entries: [...byId.values()], pageCount };
}

function snapshotFromTopics(topics) {
  const snap = {};
  for (const t of topics) {
    snap[t.slug] = { rank: t.rank, entryCount: t.entryCount ?? null, title: t.title };
  }
  return snap;
}

function diffAgenda(prevSnap, topics) {
  const prev = prevSnap || {};
  const jobs = [];

  for (const t of topics) {
    const old = prev[t.slug];
    if (!old) {
      jobs.push({ ...t, mode: 'full', reason: 'new' });
      continue;
    }
    const oldCount = old.entryCount;
    const newCount = t.entryCount;
    if (Number.isFinite(oldCount) && Number.isFinite(newCount) && newCount > oldCount) {
      jobs.push({ ...t, mode: 'light', reason: 'count+' });
    }
  }
  return jobs;
}

function jobPriority(job) {
  if (job?.reason === 'missing' || job?.reason === 'new') return 0;
  return 1;
}

async function enqueueJobs(jobs) {
  if (!jobs.length) return;
  const { topicQueue } = await chrome.storage.local.get({ topicQueue: [] });
  const queue = Array.isArray(topicQueue) ? [...topicQueue] : [];
  const bySlug = new Map(queue.map((j) => [j.slug, j]));
  for (const job of jobs) {
    const prev = bySlug.get(job.slug);
    // Prefer full over light if both queued; missing content always stays a full fetch.
    if (!prev || (prev.mode === 'light' && job.mode === 'full') || job.reason === 'missing') {
      const next = job.reason === 'missing' ? { ...job, mode: 'full', reason: 'missing' } : job;
      if (prev?.reason === 'missing' && next.reason !== 'missing' && next.mode !== 'full') continue;
      bySlug.set(job.slug, next);
    }
  }
  const ordered = [...bySlug.values()].sort(
    (a, b) => jobPriority(a) - jobPriority(b) || (a.rank || 99) - (b.rank || 99)
  );
  await chrome.storage.local.set({ topicQueue: ordered });
}

function topicLacksContent(topic) {
  if (!topic) return true;
  if (topic.storedEntryCount === 0) return true;
  if (topic.filledEntryCount === 0 && topic.storedEntryCount > 0) return true;
  return false;
}

async function missingContentJobs(settings, topics) {
  let remote = [];
  try {
    const res = await fetch(`${settings.apiBaseUrl}/api/topics`);
    if (!res.ok) return [];
    const data = await res.json();
    remote = Array.isArray(data.topics) ? data.topics : [];
  } catch {
    return [];
  }

  const bySlug = new Map(remote.map((t) => [t.slug, t]));
  const source = Array.isArray(topics) && topics.length ? topics : remote;
  const jobs = [];

  for (const t of source) {
    if (!t?.slug) continue;
    const info = bySlug.get(t.slug);
    if (info && info.storedEntryCount == null) {
      try {
        const res = await fetch(`${settings.apiBaseUrl}/api/topics/${encodeURIComponent(t.slug)}`);
        if (!res.ok) continue;
        const body = await res.json();
        const entries = body?.topic?.entries || [];
        const filled = entries.some((e) => String(e?.content || '').trim());
        if (!entries.length || !filled) {
          jobs.push({ ...t, mode: 'full', reason: 'missing' });
        }
      } catch {
        /* next tick retries */
      }
      continue;
    }
    if (!info || topicLacksContent(info)) {
      jobs.push({
        slug: t.slug,
        title: t.title,
        url: t.url,
        entryCount: t.entryCount,
        rank: t.rank,
        mode: 'full',
        reason: 'missing',
      });
    }
  }
  return jobs;
}

async function topicHasStoredEntries(settings, slug) {
  try {
    const res = await fetch(`${settings.apiBaseUrl}/api/topics/${encodeURIComponent(slug)}`);
    if (res.status === 404) return false;
    if (!res.ok) return true;
    const body = await res.json();
    return Array.isArray(body?.topic?.entries) && body.topic.entries.length > 0;
  } catch {
    return true;
  }
}

/** Recent pages first, so a titled topic gets readable content before the long crawl finishes. */
async function fetchTopicSeed(slug, agendaEntryCount) {
  return fetchChronologicalRecent(slug, agendaEntryCount, 2);
}

async function restoreActiveJobs() {
  const { topicQueue, topicQueueActive } = await chrome.storage.local.get({
    topicQueue: [],
    topicQueueActive: [],
  });
  const active = Array.isArray(topicQueueActive) ? topicQueueActive : [];
  if (!active.length) return;
  const queue = Array.isArray(topicQueue) ? [...topicQueue] : [];
  const seen = new Set(queue.map((j) => j.slug));
  for (const job of active) {
    if (!job?.slug || seen.has(job.slug)) continue;
    queue.unshift(job);
    seen.add(job.slug);
  }
  await chrome.storage.local.set({ topicQueue: queue, topicQueueActive: [] });
}

async function markTopicFetched(slug, mode) {
  const { topicFetchMeta } = await chrome.storage.local.get({ topicFetchMeta: {} });
  const meta = { ...(topicFetchMeta || {}) };
  const now = new Date().toISOString();
  meta[slug] = {
    ...(meta[slug] || {}),
    lastFetchedAt: now,
    ...(mode === 'full' ? { lastFullAt: now } : {}),
  };
  await chrome.storage.local.set({ topicFetchMeta: meta });
}

async function staleRotationJobs(topics, settings) {
  const meta = settings.topicFetchMeta || {};
  const now = Date.now();
  const jobs = [];
  for (const t of topics) {
    const m = meta[t.slug];
    const last = m?.lastFetchedAt ? Date.parse(m.lastFetchedAt) : 0;
    const lastFull = m?.lastFullAt ? Date.parse(m.lastFullAt) : 0;
    if (!last || now - last > STALE_TOPIC_MS) {
      const wantFull = !lastFull || now - lastFull > FULL_REFRESH_MS;
      jobs.push({ ...t, mode: wantFull ? 'full' : 'light', reason: wantFull ? 'stale-full' : 'stale' });
    }
  }
  // Cap rotation per tick to avoid huge queues
  return jobs.slice(0, 4);
}

const MAX_JOB_ATTEMPTS = 3;

async function syncQueuedTopic(settings, job) {
  let seeded = false;
  const empty = !(await topicHasStoredEntries(settings, job.slug));
  if (empty) {
    try {
      const seed = await fetchTopicSeed(job.slug, job.entryCount);
      if (seed.entries.length) {
        await adminFetch(settings, '/api/ingest-topic', {
          ...job,
          entries: seed.entries,
          pageCount: seed.pageCount,
          inAgenda: true,
          merge: true,
        });
        seeded = true;
      }
    } catch (err) {
      console.warn('[tatli] seed fetch failed', job.slug, err.message);
    }
  }

  try {
    const fetchFn = job.mode === 'full' ? fetchTopicFull : fetchTopicLight;
    const { entries, pageCount } = await fetchFn(job.slug, job.entryCount);
    if (!entries.length) throw new Error('Entry okunamadı (boş sonuç)');
    const saved = await adminFetch(settings, '/api/ingest-topic', {
      ...job,
      entries,
      pageCount,
      inAgenda: true,
      merge: job.mode === 'light' || seeded,
    });
    if (!saved?.stored) throw new Error('İçerik kaydedilemedi');
    await markTopicFetched(job.slug, job.mode);
    return { ok: true, slug: job.slug, n: entries.length };
  } catch (err) {
    if (seeded || (await topicHasStoredEntries(settings, job.slug))) {
      await markTopicFetched(job.slug, 'light');
      return { ok: true, slug: job.slug, n: 0, partial: true };
    }
    throw err;
  }
}

async function processTopicQueue(settings) {
  const { topicQueue } = await chrome.storage.local.get({ topicQueue: [] });
  let queue = Array.isArray(topicQueue) ? [...topicQueue] : [];
  if (!queue.length) return { processed: 0, ok: 0, failed: 0, remaining: 0 };

  const parallel = settings.maxParallel || DEFAULT_PARALLEL;
  const batch = queue.splice(0, parallel);
  await chrome.storage.local.set({ topicQueue: queue, topicQueueActive: batch });

  await setProgress({
    phase: 'queue',
    message: `Kuyruk: ${batch.map((j) => j.title || j.slug).join(', ')} (${queue.length} kaldı)`,
    topic: batch.length,
    total: batch.length + queue.length,
  });

  const retry = [];
  const results = await Promise.all(
    batch.map(async (job) => {
      try {
        return await syncQueuedTopic(settings, job);
      } catch (err) {
        const attempts = (job.attempts || 0) + 1;
        console.warn('[tatli] queue job failed', job.slug, err.message, `attempt=${attempts}`);
        if (attempts < MAX_JOB_ATTEMPTS) {
          retry.push({
            ...job,
            attempts,
            mode: job.reason === 'missing' || job.reason === 'new' ? 'full' : attempts >= 2 ? 'light' : job.mode,
          });
        }
        return { ok: false, slug: job.slug, error: err.message, attempts };
      }
    })
  );

  await chrome.storage.local.set({ topicQueueActive: [] });

  if (retry.length) await enqueueJobs(retry);

  const left = (await chrome.storage.local.get({ topicQueue: [] })).topicQueue || [];
  if (left.length) {
    return processTopicQueue(settings);
  }

  const okN = results.filter((r) => r.ok).length;
  const failN = results.filter((r) => !r.ok).length;
  const lastErr = results.find((r) => !r.ok)?.error;
  await setProgress({
    phase: failN && !okN ? 'error' : 'done',
    message: failN
      ? `Kuyruk: ${okN} ok, ${failN} hata${lastErr ? ` (${lastErr})` : ''}`
      : `Canlı güncelleme: ${okN} başlık işlendi`,
    topic: results.length,
    total: results.length,
  });
  return { processed: results.length, ok: okN, failed: failN, remaining: 0, lastErr };
}

/** Drain leftover queue without a full agenda refresh. */
async function drainQueueOnly() {
  if (syncRunning) return { skipped: true, reason: 'busy' };
  const settings = await getSettings();
  if (!settings.adminToken) return { skipped: true, reason: 'no-token' };

  syncRunning = true;
  try {
    await restoreActiveJobs();
    const missing = await missingContentJobs(settings);
    if (missing.length) await enqueueJobs(missing);
    const { topicQueue } = await chrome.storage.local.get({ topicQueue: [] });
    if (!Array.isArray(topicQueue) || !topicQueue.length) return { skipped: true, reason: 'empty' };
    if ((await cookieCount()) === 0) throw new Error('Ekşi cookie yok — eksisozluk.com’u bu tarayıcıda açın');
    const result = await processTopicQueue(settings);
    if (result.failed && !result.ok) {
      await setLastSync({ ok: false, error: result.lastErr || 'Kuyruk işleri başarısız' });
    } else {
      await setLastSync({
        ok: true,
        error: result.failed ? `Kısmi kuyruk: ${result.failed} hata` : null,
      });
    }
    return { ok: true, ...result };
  } catch (e) {
    await setLastSync({ ok: false, error: e.message });
    await setProgress({ phase: 'error', message: e.message, topic: 0, total: 0 });
    return { ok: false, error: e.message };
  } finally {
    syncRunning = false;
  }
}

/** Near-live tick: agenda poll + diff + selective queue. */
async function runAgendaTick() {
  if (syncRunning) return { skipped: true, reason: 'busy' };
  syncRunning = true;
  const settings = await getSettings();
  let agendaOk = false;
  let topicCount = 0;
  let queued = 0;

  try {
    if (!settings.adminToken) throw new Error('Options’ta ADMIN_TOKEN kaydedin');
    if ((await cookieCount()) === 0) throw new Error('Ekşi cookie yok — eksisozluk.com’u bu tarayıcıda açın');

    // Always try leftover queue first so a prior interrupt doesn't leave "Hata · kuyruk N"
    await restoreActiveJobs();
    const prior = (await chrome.storage.local.get({ topicQueue: [] })).topicQueue || [];
    if (prior.length) {
      await processTopicQueue(settings);
    }

    await setProgress({ phase: 'agenda', message: 'Gündem kontrol ediliyor…', topic: 0, total: TOPIC_LIMIT });
    const agendaHtml = await politeEksiFetch('/basliklar/gundem');
    const topics = extractTopics(agendaHtml, TOPIC_LIMIT);
    if (!topics.length) throw new Error('Gündem listesi okunamadı');

    await adminFetch(settings, '/api/agenda', { topics });
    agendaOk = true;
    topicCount = topics.length;

    const prevSnap = settings.agendaSnapshot;
    const diffJobs = diffAgenda(prevSnap, topics);
    const rotJobs = await staleRotationJobs(topics, settings);
    const missingJobs = await missingContentJobs(settings, topics);
    await enqueueJobs([...missingJobs, ...diffJobs, ...rotJobs]);
    await chrome.storage.local.set({ agendaSnapshot: snapshotFromTopics(topics) });

    const { topicQueue } = await chrome.storage.local.get({ topicQueue: [] });
    queued = Array.isArray(topicQueue) ? topicQueue.length : 0;

    if (queued) {
      await processTopicQueue(settings);
    } else {
      await setProgress({
        phase: 'done',
        message: `Gündem güncel (${topics.length} başlık)`,
        topic: topics.length,
        total: topics.length,
      });
    }

    await setLastSync({ ok: true, error: null });
    return { ok: true, topicCount, queued };
  } catch (e) {
    // If agenda failed but we already drained some queue, don't hide that — still record error.
    await setLastSync({ ok: false, error: e.message });
    await setProgress({ phase: 'error', message: e.message, topic: 0, total: 0 });
    return { ok: false, error: e.message, agendaOk, topicCount };
  } finally {
    syncRunning = false;
  }
}

/** Manual full sync of all agenda topics. */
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
    await chrome.storage.local.set({ agendaSnapshot: snapshotFromTopics(topics), topicQueue: [], topicQueueActive: [] });

    const skipped = [];
    for (let i = 0; i < topics.length; i++) {
      const t = topics[i];
      await setProgress({
        phase: 'topic',
        message: `${i + 1}/${topics.length}: ${t.title}`,
        topic: i + 1,
        total: topics.length,
        slug: t.slug,
      });
      try {
        if (!(await topicHasStoredEntries(settings, t.slug))) {
          try {
            const seed = await fetchTopicSeed(t.slug, t.entryCount);
            if (seed.entries.length) {
              await adminFetch(settings, '/api/ingest-topic', {
                ...t,
                entries: seed.entries,
                pageCount: seed.pageCount,
                inAgenda: true,
                merge: true,
              });
            }
          } catch (seedErr) {
            console.warn('[tatli] seed fetch failed', t.slug, seedErr.message);
          }
        }
        const { entries, pageCount } = await fetchTopicFull(t.slug, t.entryCount);
        if (!entries.length) throw new Error('Entry okunamadı (boş sonuç)');
        await adminFetch(settings, '/api/ingest-topic', {
          ...t,
          entries,
          pageCount,
          inAgenda: true,
          merge: false,
        });
        await markTopicFetched(t.slug, 'full');
        totalEntries += entries.length;
        totalPages += pageCount;
      } catch (topicErr) {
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
  const promise = runSyncJob().catch((e) => {
    console.warn('[tatli] sync failed', e.message);
  });
  globalThis.__tatliSync = promise;
  return { started: true };
}

async function startLiveTick() {
  if (syncRunning) return { started: false, reason: 'already-running' };
  const promise = runAgendaTick().catch((e) => {
    console.warn('[tatli] agenda tick failed', e.message);
  });
  globalThis.__tatliSync = promise;
  return { started: true };
}

/** Always run agenda tick (even if session healthy). */
async function checkAndSync() {
  const settings = await getSettings();
  if (!settings.adminToken) return { skipped: true, reason: 'no-token' };
  return startLiveTick();
}

async function getState() {
  const syncProgress = await resolveProgress();
  const settings = await getSettings();
  const queueLength = settings.topicQueue.length + settings.topicQueueActive.length;

  // Resume leftover queue after SW restart (fire-and-forget).
  if (!syncRunning && queueLength > 0) {
    const p = drainQueueOnly().catch((e) => console.warn('[tatli] auto-drain', e.message));
    globalThis.__tatliSync = p;
  }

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
      agendaMinutes: settings.agendaMinutes,
      maxParallel: settings.maxParallel,
    },
    status,
    statusError,
    cookieCount: await cookieCount(),
    syncRunning,
    syncProgress,
    queueLength,
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  await ensureAlarms(settings);
  resolveProgress().catch(() => {});
});
chrome.runtime.onStartup.addListener(async () => {
  const settings = await getSettings();
  await ensureAlarms(settings);
  resolveProgress().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_AGENDA || alarm.name === ALARM_SESSION) {
    checkAndSync().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'GET_STATE') return getState();
    if (msg?.type === 'SYNC') return { ok: true, result: await startSync() };
    if (msg?.type === 'LIVE_TICK') return { ok: true, result: await startLiveTick() };
    if (msg?.type === 'SYNC_WAIT') return { ok: true, result: await runSyncJob() };
    if (msg?.type === 'CHECK_AND_SYNC') return { ok: true, result: await checkAndSync() };
    if (msg?.type === 'RESET_SYNC') return resetSyncState();
    if (msg?.type === 'DRAIN_QUEUE') return { ok: true, result: await drainQueueOnly() };
    if (msg?.type === 'RELOAD_ALARMS') {
      const settings = await getSettings();
      await ensureAlarms(settings);
      return { ok: true, agendaMinutes: settings.agendaMinutes, maxParallel: settings.maxParallel };
    }
    throw new Error('Bilinmeyen mesaj');
  })()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});
