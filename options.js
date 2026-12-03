const DEFAULT_API = 'https://tatli-sozluk-backend-production.up.railway.app';

async function load() {
  const data = await chrome.storage.local.get({
    apiBaseUrl: DEFAULT_API,
    adminToken: '',
  });
  document.getElementById('apiBaseUrl').value = data.apiBaseUrl || DEFAULT_API;
  document.getElementById('adminToken').value = data.adminToken || '';
}

async function save() {
  const apiBaseUrl = document.getElementById('apiBaseUrl').value.trim().replace(/\/$/, '') || DEFAULT_API;
  const adminToken = document.getElementById('adminToken').value.trim();
  await chrome.storage.local.set({ apiBaseUrl, adminToken });
  const el = document.getElementById('saved');
  el.hidden = false;
  setTimeout(() => {
    el.hidden = true;
  }, 1500);
}

document.getElementById('save').addEventListener('click', save);
load();
