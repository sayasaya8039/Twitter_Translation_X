// Twitter Translation X — options page script.
'use strict';

const PROVIDERS = ['gemini', 'openai', 'claude'];
const BACKENDS = ['chrome', 'gemini', 'openai', 'claude'];

const el = (id) => document.getElementById(id);

function showToast(message, ms = 2000) {
  const toast = el('ttx-toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { toast.hidden = true; }, ms);
}

function sendMessage(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(resp);
      });
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

async function loadConfig() {
  const cfg = await sendMessage({ type: 'tdx-translator-get-config' });
  return cfg || {};
}

async function saveConfig(partial) {
  return sendMessage({ type: 'tdx-translator-set-config', config: partial });
}

async function loadKeyStatus() {
  const resp = await sendMessage({ type: 'tdx-translator-get-key-status' });
  return (resp && resp.status) || {};
}

function renderKeyStatus(status) {
  for (const p of PROVIDERS) {
    const s = el(`ttx-status-${p}`);
    if (!s) continue;
    if (status[p]) {
      s.textContent = '✓ 保存済み';
      s.classList.add('ok');
    } else {
      s.textContent = '未設定';
      s.classList.remove('ok');
    }
  }
}

function renderFallback(fallback) {
  const box = el('ttx-fallback-list');
  box.innerHTML = '';
  fallback.forEach((name, idx) => {
    const item = document.createElement('div');
    item.className = 'fallback-item';
    item.draggable = true;
    const nameEl = document.createElement('span');
    nameEl.className = 'name';
    nameEl.textContent = `${idx + 1}. ${name}`;
    item.appendChild(nameEl);

    const upBtn = document.createElement('button');
    upBtn.textContent = '↑';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', () => moveFallback(idx, -1));
    item.appendChild(upBtn);

    const downBtn = document.createElement('button');
    downBtn.textContent = '↓';
    downBtn.disabled = idx === fallback.length - 1;
    downBtn.addEventListener('click', () => moveFallback(idx, 1));
    item.appendChild(downBtn);

    const removeBtn = document.createElement('button');
    removeBtn.textContent = '×';
    removeBtn.title = 'フォールバックから除外';
    removeBtn.addEventListener('click', () => removeFallback(idx));
    item.appendChild(removeBtn);

    box.appendChild(item);
  });

  // Missing backends (add-back buttons)
  const missing = BACKENDS.filter((b) => !fallback.includes(b));
  if (missing.length > 0) {
    const addRow = document.createElement('div');
    addRow.className = 'fallback-item';
    addRow.style.borderStyle = 'dashed';
    addRow.textContent = '追加: ';
    missing.forEach((b) => {
      const btn = document.createElement('button');
      btn.textContent = `+ ${b}`;
      btn.addEventListener('click', () => addFallback(b));
      addRow.appendChild(btn);
    });
    box.appendChild(addRow);
  }
}

let _currentConfig = null;

async function moveFallback(idx, delta) {
  if (!_currentConfig) return;
  const fb = _currentConfig.fallback.slice();
  const j = idx + delta;
  if (j < 0 || j >= fb.length) return;
  [fb[idx], fb[j]] = [fb[j], fb[idx]];
  const resp = await saveConfig({ fallback: fb });
  if (resp && resp.ok) {
    _currentConfig = resp.config;
    renderFallback(_currentConfig.fallback);
  }
}

async function removeFallback(idx) {
  if (!_currentConfig) return;
  const fb = _currentConfig.fallback.slice();
  fb.splice(idx, 1);
  if (fb.length === 0) {
    showToast('フォールバックは最低1つ必要です');
    return;
  }
  const resp = await saveConfig({ fallback: fb });
  if (resp && resp.ok) {
    _currentConfig = resp.config;
    renderFallback(_currentConfig.fallback);
  }
}

async function addFallback(name) {
  if (!_currentConfig) return;
  const fb = _currentConfig.fallback.slice();
  if (fb.includes(name)) return;
  fb.push(name);
  const resp = await saveConfig({ fallback: fb });
  if (resp && resp.ok) {
    _currentConfig = resp.config;
    renderFallback(_currentConfig.fallback);
  }
}

async function applyConfigToUI(cfg) {
  _currentConfig = cfg;
  el('ttx-enabled').checked = !!cfg.enabled;
  el('ttx-target-lang').value = cfg.targetLang || 'ja';
  el('ttx-mode').value = cfg.mode || 'hybrid';
  el('ttx-primary').value = cfg.primary || 'chrome';

  const models = cfg.models || {};
  if (models.gemini) el('ttx-model-gemini').value = models.gemini;
  if (models.openai) el('ttx-model-openai').value = models.openai;
  if (models.claude) el('ttx-model-claude').value = models.claude;

  renderFallback(cfg.fallback || []);

  el('ttx-hide-ads').checked = !!cfg.hideAds;
  el('ttx-hide-upsell').checked = !!cfg.hidePremiumUpsell;
}

function bindConfigInputs() {
  el('ttx-enabled').addEventListener('change', async (e) => {
    const r = await saveConfig({ enabled: e.target.checked });
    if (r && r.ok) { _currentConfig = r.config; showToast('自動翻訳: ' + (e.target.checked ? 'ON' : 'OFF')); }
  });

  el('ttx-target-lang').addEventListener('change', async (e) => {
    const r = await saveConfig({ targetLang: e.target.value });
    if (r && r.ok) { _currentConfig = r.config; showToast('翻訳先言語を保存しました'); }
  });

  el('ttx-mode').addEventListener('change', async (e) => {
    const r = await saveConfig({ mode: e.target.value });
    if (r && r.ok) { _currentConfig = r.config; showToast('優先モードを保存しました'); }
  });

  el('ttx-primary').addEventListener('change', async (e) => {
    const r = await saveConfig({ primary: e.target.value });
    if (r && r.ok) { _currentConfig = r.config; showToast('プライマリを保存しました'); }
  });

  for (const p of PROVIDERS) {
    el(`ttx-model-${p}`).addEventListener('change', async (e) => {
      const patch = { models: { [p]: e.target.value } };
      const r = await saveConfig(patch);
      if (r && r.ok) { _currentConfig = r.config; showToast(`${p} モデルを保存しました`); }
    });
  }

  el('ttx-hide-ads').addEventListener('change', async (e) => {
    const r = await saveConfig({ hideAds: e.target.checked });
    if (r && r.ok) { _currentConfig = r.config; showToast('広告非表示: ' + (e.target.checked ? 'ON' : 'OFF')); }
  });

  el('ttx-hide-upsell').addEventListener('change', async (e) => {
    const r = await saveConfig({ hidePremiumUpsell: e.target.checked });
    if (r && r.ok) { _currentConfig = r.config; showToast('勧誘非表示: ' + (e.target.checked ? 'ON' : 'OFF')); }
  });
}

function bindKeyButtons() {
  document.querySelectorAll('.btn-save-key').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.provider;
      const input = el(`ttx-key-${p}`);
      const key = (input.value || '').trim();
      if (!key) {
        showToast('キーを入力してください');
        return;
      }
      const r = await sendMessage({ type: 'tdx-translator-set-key', provider: p, key });
      if (r && r.ok) {
        input.value = '';
        showToast(`${p} キーを保存しました`);
        const status = await loadKeyStatus();
        renderKeyStatus(status);
      } else {
        showToast(`保存失敗: ${r && r.error}`);
      }
    });
  });

  document.querySelectorAll('.btn-clear-key').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = btn.dataset.provider;
      const r = await sendMessage({ type: 'tdx-translator-set-key', provider: p, key: '' });
      if (r && r.ok) {
        el(`ttx-key-${p}`).value = '';
        showToast(`${p} キーをクリアしました`);
        const status = await loadKeyStatus();
        renderKeyStatus(status);
      }
    });
  });
}

function bindDiagButtons() {
  el('ttx-btn-refresh-diag').addEventListener('click', refreshDiag);
  el('ttx-btn-reset-usage').addEventListener('click', async () => {
    const r = await sendMessage({ type: 'tdx-translator-reset-usage' });
    if (r && r.ok) {
      showToast('使用量をリセットしました');
      refreshDiag();
    }
  });
}

async function refreshDiag() {
  const [diag, usage] = await Promise.all([
    sendMessage({ type: 'tdx-translator-diagnostics' }),
    sendMessage({ type: 'tdx-translator-get-usage' }),
  ]);
  const output = {
    chromeAi: diag && diag.chromeAi,
    wasm: diag && diag.wasm,
    worker: diag && diag.worker,
    cache: diag && diag.cache,
    lastReportTs: diag && diag.lastReportTs
      ? new Date(diag.lastReportTs).toISOString()
      : null,
    usage: {
      month: usage && usage.month,
      totalCost: usage && usage.totalCost,
      byProvider: usage && usage.byProvider,
    },
  };
  el('ttx-diag-output').textContent = JSON.stringify(output, null, 2);
}

function setVersion() {
  try {
    const v = chrome.runtime.getManifest().version;
    el('ttx-version').textContent = v;
  } catch (_) {
    el('ttx-version').textContent = '?';
  }
}

(async function init() {
  setVersion();
  const cfg = await loadConfig();
  await applyConfigToUI(cfg);
  const status = await loadKeyStatus();
  renderKeyStatus(status);
  bindConfigInputs();
  bindKeyButtons();
  bindDiagButtons();
})();
