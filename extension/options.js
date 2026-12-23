const $ = (id) => document.getElementById(id);

chrome.storage.local.get({ server: '', token: '', enabled: true }, (items) => {
  $('server').value = items.server;
  $('token').value = items.token;
  $('enabled').checked = items.enabled;
});

$('save').addEventListener('click', () => {
  const server = $('server').value.trim().replace(/\/+$/, '');
  const token = $('token').value.trim();
  const enabled = $('enabled').checked;
  chrome.storage.local.set({ server, token, enabled }, () => {
    $('status').textContent = 'Saved.';
    setTimeout(() => { $('status').textContent = ''; }, 2500);
  });
});
