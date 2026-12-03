const $ = (id) => document.getElementById(id);

function send(type) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res);
    });
  });
}

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('tr-TR');
  } catch {
    return iso;
  }
}

function setMessage(text, kind) {
  const el = $('message');
  if (!text) {
    el.className = 'msg hidden';
    el.textContent = '';
    return;
  }
  el.className = `msg ${kind || ''}`;
  el.textContent = text;
}

function renderState(state) {
  const { settings, status, statusError, cookieCount, syncRunning, syncProgress } = state;
  $('configWarn').classList.toggle('hidden', settings.hasToken);
  $('cookieCount').textContent = `${cookieCount} adet`;

  if (statusError) {
    $('sessionState').textContent = `API hata: ${statusError}`;
  } else if (!status) {
    $('sessionState').textContent = '—';
  } else if (!status.sessionConfigured) {
    $('sessionState').textContent = 'Yok';
  } else if (status.sessionHealthy) {
    $('sessionState').textContent = 'Sağlıklı';
  } else {
    $('sessionState').textContent = status.lastError ? `Yenilenmeli (${status.lastError})` : 'Yenilenmeli';
  }

  if (settings.lastSyncAt == null) {
    $('lastSync').textContent = '—';
  } else {
    const mark = settings.lastSyncOk ? 'OK' : 'Hata';
    $('lastSync').textContent = `${mark} · ${fmtTime(settings.lastSyncAt)}`;
  }

  if (settings.lastSyncOk === false && settings.lastSyncError) {
    setMessage(settings.lastSyncError, 'err');
  }

  if (syncRunning || (syncProgress && syncProgress.phase && syncProgress.phase !== 'done' && syncProgress.phase !== 'error')) {
    const msg = syncProgress?.message || 'Senkronizasyon sürüyor…';
    setMessage(msg, 'ok');
    $('syncBtn').disabled = true;
    $('syncBtn').textContent = 'Çalışıyor…';
  }
}

let pollTimer = null;

async function refresh() {
  const res = await send('GET_STATE');
  if (!res?.ok) {
    setMessage(res?.error || 'Durum alınamadı', 'err');
    return null;
  }
  renderState(res.data);
  return res.data;
}

async function pollUntilDone() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    const state = await refresh();
    if (!state) return;
    const phase = state.syncProgress?.phase;
    const running = state.syncRunning;
    if (!running && (phase === 'done' || phase === 'error' || !phase)) {
      clearInterval(pollTimer);
      pollTimer = null;
      $('syncBtn').disabled = false;
      $('syncBtn').textContent = 'Gündemi senkronize et';
      $('checkBtn').disabled = false;
      if (phase === 'done') {
        setMessage(state.syncProgress.message || 'Tamamlandı.', 'ok');
      } else if (state.settings.lastSyncOk === false && state.settings.lastSyncError) {
        setMessage(state.settings.lastSyncError, 'err');
      }
    }
  }, 1500);
}

async function run(type) {
  const syncBtn = $('syncBtn');
  const checkBtn = $('checkBtn');
  syncBtn.disabled = true;
  checkBtn.disabled = true;
  setMessage('Başlatılıyor… Popup’u açık tutmanız iyi olur.', 'ok');
  try {
    const res = await send(type);
    if (!res?.ok) {
      setMessage(res?.error || 'İşlem başarısız', 'err');
      syncBtn.disabled = false;
      checkBtn.disabled = false;
      return;
    }
    if (type === 'CHECK_AND_SYNC' && res.data?.result?.skipped) {
      const reason = res.data.result.reason;
      if (reason === 'healthy') setMessage('Oturum sağlıklı; sync gerekmedi.', 'ok');
      else if (reason === 'no-token') setMessage('ADMIN_TOKEN yok; Options’ı doldurun.', 'err');
      else setMessage(`Atlandı: ${reason}`, 'err');
      syncBtn.disabled = false;
      checkBtn.disabled = false;
      await refresh();
      return;
    }
    // Background sync started — poll progress
    await pollUntilDone();
  } catch (e) {
    setMessage(e.message || 'Bilinmeyen hata', 'err');
    syncBtn.disabled = false;
    checkBtn.disabled = false;
  }
}

$('syncBtn').addEventListener('click', () => run('SYNC'));
$('checkBtn').addEventListener('click', () => run('CHECK_AND_SYNC'));
$('openOptions').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

refresh().then((state) => {
  if (state?.syncRunning) pollUntilDone();
});
