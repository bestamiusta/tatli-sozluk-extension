const DEFAULT_API = 'https://tatli-sozluk-backend-production.up.railway.app';

async function load() {
  const data = await chrome.storage.local.get({
    apiBaseUrl: DEFAULT_API,
    adminToken: '',
    agendaMinutes: 1,
    maxParallel: 2,
  });
  document.getElementById('apiBaseUrl').value = data.apiBaseUrl || DEFAULT_API;
  document.getElementById('adminToken').value = data.adminToken || '';
  document.getElementById('agendaMinutes').value = data.agendaMinutes ?? 1;
  document.getElementById('maxParallel').value = data.maxParallel ?? 2;
}

async function save() {
  const apiBaseUrl = document.getElementById('apiBaseUrl').value.trim().replace(/\/$/, '') || DEFAULT_API;
  const adminToken = document.getElementById('adminToken').value.trim();
  const agendaMinutes = Math.max(1, Math.min(30, parseInt(document.getElementById('agendaMinutes').value, 10) || 1));
  const maxParallel = Math.max(1, Math.min(3, parseInt(document.getElementById('maxParallel').value, 10) || 2));
  await chrome.storage.local.set({ apiBaseUrl, adminToken, agendaMinutes, maxParallel });
  chrome.runtime.sendMessage({ type: 'RELOAD_ALARMS' }, () => {});
  document.getElementById('agendaMinutes').value = agendaMinutes;
  document.getElementById('maxParallel').value = maxParallel;
  const el = document.getElementById('saved');
  el.hidden = false;
  setTimeout(() => {
    el.hidden = true;
  }, 1500);
}

document.getElementById('save').addEventListener('click', save);
load();
