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
  const { settings, status, statusError, cookieCount } = state;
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
    $('sessionState').textContent = status.lastError
      ? `Yenilenmeli (${status.lastError})`
      : 'Yenilenmeli';
  }

  if (settings.lastSyncAt == null) {
    $('lastSync').textContent = '—';
  } else {
    const mark = settings.lastSyncOk ? 'OK' : 'Hata';
    $('lastSync').textContent = `${mark} · ${fmtTime(settings.lastSyncAt)}`;
  }
}

async function refresh() {
  const res = await send('GET_STATE');
  if (!res?.ok) {
    setMessage(res?.error || 'Durum alınamadı', 'err');
    return;
  }
  renderState(res.data);
}

async function run(type, busyLabel) {
  const syncBtn = $('syncBtn');
  const checkBtn = $('checkBtn');
  syncBtn.disabled = true;
  checkBtn.disabled = true;
  const prev = syncBtn.textContent;
  if (type === 'SYNC') syncBtn.textContent = busyLabel;
  setMessage('');
  try {
    const res = await send(type);
    if (!res?.ok) {
      setMessage(res?.error || 'İşlem başarısız', 'err');
    } else if (type === 'CHECK_AND_SYNC' && res.data?.result?.skipped) {
      const reason = res.data.result.reason;
      if (reason === 'healthy') setMessage('Oturum sağlıklı; sync gerekmedi.', 'ok');
      else if (reason === 'no-token') setMessage('ADMIN_TOKEN yok; Options’ı doldurun.', 'err');
      else setMessage(`Atlandı: ${reason}`, 'err');
    } else if (res.data?.result?.warning) {
      setMessage(`Kayıt uyarısı: ${res.data.result.warning}`, 'err');
    } else {
      const r = res.data?.result || {};
      const stats =
        r.totalEntries != null
          ? ` ${r.totalEntries} entry / ${r.totalPages || '?'} sayfa.`
          : '';
      setMessage(
        type === 'SYNC' ? `Gündem kaydedildi.${stats}` : `Kontrol tamam.${stats}`,
        'ok'
      );
    }
  } finally {
    syncBtn.textContent = prev;
    syncBtn.disabled = false;
    checkBtn.disabled = false;
    await refresh();
  }
}

$('syncBtn').addEventListener('click', () => run('SYNC', 'Gönderiliyor…'));
$('checkBtn').addEventListener('click', () => run('CHECK_AND_SYNC', 'Kontrol…'));
$('openOptions').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

refresh();
