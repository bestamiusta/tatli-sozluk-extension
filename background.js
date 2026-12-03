const DEFAULT_API = 'https://tatli-sozluk-backend-production.up.railway.app';
const ALARM_NAME = 'tatli-session';
const ALARM_MINUTES = 30;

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

async function buildCookieHeader() {
  const cookies = await chrome.cookies.getAll({ domain: 'eksisozluk.com' });
  if (!cookies.length) return '';
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

async function fetchStatus(settings) {
  const res = await fetch(`${settings.apiBaseUrl}/api/status`);
  if (!res.ok) throw new Error(`Status HTTP ${res.status}`);
  return res.json();
}

async function syncSession() {
  const settings = await getSettings();
  if (!settings.adminToken) {
    const err = 'Options’ta ADMIN_TOKEN kaydedin';
    await setLastSync({ ok: false, error: err });
    throw new Error(err);
  }

  const cookie = await buildCookieHeader();
  if (!cookie) {
    const err = 'Ekşi cookie bulunamadı — eksisozluk.com’u bu tarayıcıda açın';
    await setLastSync({ ok: false, error: err });
    throw new Error(err);
  }

  const res = await fetch(`${settings.apiBaseUrl}/api/session`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-admin-token': settings.adminToken,
    },
    body: JSON.stringify({ cookie, refresh: true }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = body.error || `Sync HTTP ${res.status}`;
    await setLastSync({ ok: false, error: err });
    throw new Error(err);
  }

  const refreshFailed = body.refresh && body.refresh.ok === false;
  if (refreshFailed) {
    const err = body.refresh.error || 'Refresh başarısız';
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
  const cookieCount = (await chrome.cookies.getAll({ domain: 'eksisozluk.com' })).length;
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
    cookieCount,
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
