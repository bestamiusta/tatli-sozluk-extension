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

function setBusy(running) {
  $('syncBtn').disabled = running;
  $('checkBtn').disabled = running;
  $('resetBtn').disabled = running;
  $('syncBtn').textContent = running ? 'Çalışıyor…' : 'Tam senkronize et';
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
    const q = state.queueLength ? ` · kuyruk ${state.queueLength}` : '';
    $('lastSync').textContent = `${mark} · ${fmtTime(settings.lastSyncAt)}${q}`;
  }

  // Only trust in-memory syncRunning — storage phase alone can be stale after SW restart.
  if (syncRunning) {
    setMessage(syncProgress?.message || 'Senkronizasyon sürüyor…', 'ok');
    setBusy(true);
    return;
  }

  setBusy(false);

  if (state.queueLength > 0) {
    setMessage(`Kuyrukta ${state.queueLength} başlık bekliyor; arka planda işleniyor…`, 'ok');
  } else if (syncProgress?.phase === 'done') {
    setMessage(syncProgress.message || 'Tamamlandı.', 'ok');
  } else if (syncProgress?.phase === 'error' || (settings.lastSyncOk === false && settings.lastSyncError)) {
    setMessage(syncProgress?.message || settings.lastSyncError || 'Hata', 'err');
  } else {
    setMessage('', null);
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
    if (!state.syncRunning) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }, 1500);
}

async function run(type) {
  setBusy(true);
  setMessage('Başlatılıyor…', 'ok');
  try {
    const res = await send(type);
    if (!res?.ok) {
      setMessage(res?.error || 'İşlem başarısız', 'err');
      setBusy(false);
      return;
    }
    if (type === 'CHECK_AND_SYNC' && res.data?.result?.skipped) {
      const reason = res.data.result.reason;
      if (reason === 'no-token') setMessage('ADMIN_TOKEN yok; Options’ı doldurun.', 'err');
      else if (reason === 'already-running' || reason === 'busy') setMessage('Sync zaten çalışıyor.', 'ok');
      else setMessage(`Atlandı: ${reason}`, 'err');
      setBusy(false);
      await refresh();
      return;
    }
    if (res.data?.result?.started === false && res.data?.result?.reason === 'already-running') {
      setMessage('Sync zaten çalışıyor.', 'ok');
    }
    await pollUntilDone();
  } catch (e) {
    setMessage(e.message || 'Bilinmeyen hata', 'err');
    setBusy(false);
  }
}

$('syncBtn').addEventListener('click', () => run('SYNC'));
$('checkBtn').addEventListener('click', () => run('CHECK_AND_SYNC'));
$('resetBtn').addEventListener('click', async () => {
  const res = await send('RESET_SYNC');
  if (!res?.ok) {
    setMessage(res?.error || 'Sıfırlanamadı', 'err');
    return;
  }
  setMessage('Takılı sync sıfırlandı. Yeniden senkronize edebilirsiniz.', 'ok');
  setBusy(false);
  await refresh();
});
$('openOptions').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

refresh().then((state) => {
  if (state?.syncRunning) pollUntilDone();
});
