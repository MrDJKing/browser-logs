const $ = (id) => document.getElementById(id);

function render(status) {
  $('enabled').checked = status.enabled;
  $('backend').value = status.backendUrl;
  $('bodies').checked = status.captureBodies;
  const s = status.stats;
  $('stats').innerHTML =
    `captured ${s.captured} · sent ${s.sent} · queued ${s.queued} · pending ${s.pending}<br>` +
    `tabs attached: ${s.tabs} · dropped: ${s.dropped}<br>` +
    (s.lastError ? `<span class="err">last error: ${s.lastError}</span>` : `<span class="ok">connected</span>`);
}

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'getStatus' });
  render(status);
}

$('enabled').onchange = async () => {
  await chrome.runtime.sendMessage({ type: 'setConfig', enabled: $('enabled').checked });
  refresh();
};

$('bodies').onchange = async () => {
  await chrome.runtime.sendMessage({ type: 'setConfig', captureBodies: $('bodies').checked });
  refresh();
};

$('save').onclick = async () => {
  await chrome.runtime.sendMessage({ type: 'setConfig', backendUrl: $('backend').value.trim() });
  refresh();
};

refresh();
setInterval(refresh, 2000);
