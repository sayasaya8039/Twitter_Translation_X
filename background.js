// Twitter Translation X — background service worker.
// 役割:
//   1. 設定 / APIキーの保管と取得 (chrome.storage.local)
//   2. Gemini / OpenAI / Claude への HTTPS プロキシ（content script から CORS 迂回）
//   3. 使用量と診断情報のキャッシュ
// 元: TweetDeckX background.js の translator 関連部分のみを抽出。
//     cookie bridge / declarativeNetRequest / webRequest / deck.html 起動は削除。

'use strict';

// -------------------------------------------------------
// Action click → open options page
// -------------------------------------------------------
chrome.action.onClicked.addListener(() => {
  try {
    chrome.runtime.openOptionsPage();
  } catch (_) {
    const url = chrome.runtime.getURL('options.html');
    chrome.tabs.create({ url });
  }
});

// -------------------------------------------------------
// Translator proxy (fallback translation pipeline)
// -------------------------------------------------------
// Keys are stored under chrome.storage.local and never exposed to
// content scripts. All paid-API fetches happen from the service
// worker, which also avoids CORS issues.

const TDX_KEY_STORE = 'tdx-translator-keys';     // { gemini, openai, claude }
const TDX_CONFIG_STORE = 'tdx-translator-config'; // router config (no keys)

// 設定 UI が連続で値を更新したとき (slider/select 連打) に毎回 RMW する
// のを防ぐため、同一 key への書き込みを 50ms 後に最新値だけまとめる。
const TDX_STORAGE_DEBOUNCE_MS = 50;
const _tdxPendingWrites = new Map();

function tdxScheduleStorageWrite(key, value) {
  return new Promise((resolve) => {
    const existing = _tdxPendingWrites.get(key);
    if (existing) {
      existing.value = value;
      existing.waiters.push(resolve);
      return;
    }
    const slot = { value, waiters: [resolve], timer: null };
    slot.timer = setTimeout(async () => {
      _tdxPendingWrites.delete(key);
      try {
        await chrome.storage.local.set({ [key]: slot.value });
      } catch (_) { /* swallow */ }
      for (const w of slot.waiters) {
        try { w(); } catch (_) {}
      }
    }, TDX_STORAGE_DEBOUNCE_MS);
    _tdxPendingWrites.set(key, slot);
  });
}

const TDX_DEFAULT_CONFIG = {
  enabled: true,
  targetLang: 'ja',
  mode: 'hybrid', // 'chrome-only' | 'hybrid' | 'paid-first'
  primary: 'chrome',
  fallback: ['gemini', 'openai', 'claude'],
  models: {
    gemini: 'gemini-2.5-flash',
    openai: 'gpt-5.4-mini',
    claude: 'claude-haiku-4-5-20251001',
  },
  hideAds: false,
  hidePremiumUpsell: false,
};

const TDX_VALID_MODES = new Set(['chrome-only', 'hybrid', 'paid-first']);
const TDX_VALID_BACKENDS = new Set(['chrome', 'gemini', 'openai', 'claude']);
const TDX_PROXY_TIMEOUT_MS = 30000;

async function tdxGetKeys() {
  const stored = await chrome.storage.local.get(TDX_KEY_STORE);
  return stored[TDX_KEY_STORE] || {};
}

async function tdxSetKey(provider, key) {
  const keys = await tdxGetKeys();
  if (typeof key === 'string' && key.length > 0) {
    keys[provider] = key;
  } else {
    delete keys[provider];
  }
  await chrome.storage.local.set({ [TDX_KEY_STORE]: keys });
}

function sanitizeBackendList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const name of list) {
    if (typeof name !== 'string') continue;
    if (!TDX_VALID_BACKENDS.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out.length > 0 ? out : null;
}

async function tdxGetConfig() {
  const stored = await chrome.storage.local.get(TDX_CONFIG_STORE);
  const saved = stored[TDX_CONFIG_STORE] || {};
  const mode = TDX_VALID_MODES.has(saved.mode) ? saved.mode : TDX_DEFAULT_CONFIG.mode;
  const fallback = sanitizeBackendList(saved.fallback) || TDX_DEFAULT_CONFIG.fallback.slice();
  const primary = (typeof saved.primary === 'string' && TDX_VALID_BACKENDS.has(saved.primary))
    ? saved.primary
    : TDX_DEFAULT_CONFIG.primary;
  return {
    enabled: typeof saved.enabled === 'boolean' ? saved.enabled : TDX_DEFAULT_CONFIG.enabled,
    targetLang: (typeof saved.targetLang === 'string' && saved.targetLang) ? saved.targetLang : TDX_DEFAULT_CONFIG.targetLang,
    mode,
    primary,
    fallback,
    models: { ...TDX_DEFAULT_CONFIG.models, ...(saved.models || {}) },
    hideAds: typeof saved.hideAds === 'boolean' ? saved.hideAds : TDX_DEFAULT_CONFIG.hideAds,
    hidePremiumUpsell: typeof saved.hidePremiumUpsell === 'boolean' ? saved.hidePremiumUpsell : TDX_DEFAULT_CONFIG.hidePremiumUpsell,
  };
}

async function tdxSetConfig(partial) {
  const current = await tdxGetConfig();
  const next = { ...current };
  if (partial && typeof partial === 'object') {
    if (typeof partial.enabled === 'boolean') next.enabled = partial.enabled;
    if (typeof partial.targetLang === 'string' && partial.targetLang) next.targetLang = partial.targetLang;
    if (typeof partial.mode === 'string' && TDX_VALID_MODES.has(partial.mode)) next.mode = partial.mode;
    if (typeof partial.primary === 'string' && TDX_VALID_BACKENDS.has(partial.primary)) next.primary = partial.primary;
    const sanitizedFallback = sanitizeBackendList(partial.fallback);
    if (sanitizedFallback) next.fallback = sanitizedFallback;
    if (partial.models && typeof partial.models === 'object') {
      next.models = { ...next.models, ...partial.models };
    }
    if (typeof partial.hideAds === 'boolean') next.hideAds = partial.hideAds;
    if (typeof partial.hidePremiumUpsell === 'boolean') next.hidePremiumUpsell = partial.hidePremiumUpsell;
  }
  await tdxScheduleStorageWrite(TDX_CONFIG_STORE, next);
  tdxBroadcastConfigUpdate(next);
  return next;
}

async function tdxBroadcastConfigUpdate(config) {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://x.com/*', 'https://twitter.com/*'],
    });
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.tabs.sendMessage(tab.id, { type: 'tdx-translator-config-updated', config })
        .catch(() => { /* tab may not have content scripts */ });
    }
  } catch (_) {}
  try {
    chrome.runtime.sendMessage({ type: 'tdx-translator-config-updated', config })
      .catch(() => { /* no receivers */ });
  } catch (_) {}
}

async function tdxFetchWithTimeout(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TDX_PROXY_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new Error(`request timed out after ${TDX_PROXY_TIMEOUT_MS}ms`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function tdxProxyFetch(provider, model, payload) {
  const keys = await tdxGetKeys();

  if (provider === 'gemini') {
    const key = keys.gemini;
    if (!key) throw new Error('Gemini API key not set');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const resp = await tdxFetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify(payload),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(`Gemini ${resp.status}: ${body?.error?.message || resp.statusText}`);
    }
    return body;
  }

  if (provider === 'openai') {
    const key = keys.openai;
    if (!key) throw new Error('OpenAI API key not set');
    const resp = await tdxFetchWithTimeout('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${key}`,
      },
      body: JSON.stringify(payload),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(`OpenAI ${resp.status}: ${body?.error?.message || resp.statusText}`);
    }
    return body;
  }

  if (provider === 'claude') {
    const key = keys.claude;
    if (!key) throw new Error('Claude API key not set');
    const resp = await tdxFetchWithTimeout('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify(payload),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(`Claude ${resp.status}: ${body?.error?.message || resp.statusText}`);
    }
    return body;
  }

  throw new Error(`Unknown translator provider: ${provider}`);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'tdx-translator-set-key') {
    tdxSetKey(msg.provider, msg.key)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg.type === 'tdx-translator-get-key-status') {
    tdxGetKeys()
      .then((keys) => {
        const status = {};
        for (const p of ['gemini', 'openai', 'claude']) {
          status[p] = !!(keys[p] && keys[p].length > 0);
        }
        sendResponse({ ok: true, status });
      })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg.type === 'tdx-translator-get-config') {
    tdxGetConfig()
      .then((config) => sendResponse(config))
      .catch(() => sendResponse(null));
    return true;
  }

  if (msg.type === 'tdx-translator-set-config') {
    tdxSetConfig(msg.config || {})
      .then((config) => sendResponse({ ok: true, config }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg.type === 'tdx-translator-proxy') {
    tdxProxyFetch(msg.provider, msg.model, msg.payload)
      .then((body) => sendResponse({ ok: true, body }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg.type === 'tdx-translator-get-usage') {
    chrome.storage.local.get('tdx-translator-usage', (r) => {
      const raw = r['tdx-translator-usage'] || {};
      const byModel = (raw && typeof raw.byModel === 'object' && raw.byModel) ? raw.byModel : {};
      const byProvider = {};
      let totalCost = 0;
      for (const [modelId, e] of Object.entries(byModel)) {
        if (!e || typeof e !== 'object') continue;
        const provider = tdxProviderFromModel(modelId);
        if (!byProvider[provider]) {
          byProvider[provider] = {
            calls: 0, errors: 0, cost: 0,
            inputTokens: 0, outputTokens: 0, chars: 0,
          };
        }
        const p = byProvider[provider];
        p.calls        += Number(e.calls)     || 0;
        p.errors       += Number(e.failures)  || 0;
        p.inputTokens  += Number(e.inTokens)  || 0;
        p.outputTokens += Number(e.outTokens) || 0;
        const cost = Number(e.costUsd) || 0;
        p.cost   += cost;
        totalCost += cost;
        if (provider === 'chrome') {
          p.chars += Number(e.chars) || Number(e.inTokens) || 0;
        }
      }
      const d = new Date();
      const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      sendResponse({ month, byProvider, totalCost, byModel });
    });
    return true;
  }

  if (msg.type === 'tdx-translator-reset-usage') {
    chrome.storage.local.set({ 'tdx-translator-usage': { byModel: {} } }, () => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'tdx-translator-diagnostics') {
    const chromeAi = {
      translator: typeof self !== 'undefined' && 'Translator' in self,
      languageDetector: typeof self !== 'undefined' && 'LanguageDetector' in self,
    };
    chrome.storage.local.get('tdx-translator-diag', (r) => {
      const cached = (r && r['tdx-translator-diag']) || {};
      sendResponse({
        chromeAi,
        wasm: cached.wasm || null,
        worker: cached.worker || null,
        queue: cached.queue || null,
        cache: cached.cache || null,
        lastReportTs: cached.ts || null,
      });
    });
    return true;
  }

  if (msg.type === 'tdx-translator-diag-report') {
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
    const cleaned = {
      wasm: payload.wasm || null,
      worker: payload.worker || null,
      queue: payload.queue || null,
      cache: payload.cache || null,
      ts: Date.now(),
    };
    chrome.storage.local.set({ 'tdx-translator-diag': cleaned }, () => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'tdx-metrics-read') {
    chrome.storage.local.get('tdx-translator-metrics', (result) => {
      const stored = result && result['tdx-translator-metrics'];
      const metrics = stored && typeof stored === 'object' && stored.snapshot ? stored.snapshot : null;
      sendResponse({ ok: true, metrics });
    });
    return true;
  }

  if (msg.type === 'tdx-metrics-reset') {
    chrome.storage.local.remove('tdx-translator-metrics', () => {
      sendResponse({ ok: true });
    });
    return true;
  }
});

function tdxProviderFromModel(modelId) {
  if (typeof modelId !== 'string' || !modelId) return 'unknown';
  const id = modelId.toLowerCase();
  if (id === 'chrome' || id.startsWith('chrome-')) return 'chrome';
  if (id.startsWith('gemini') || id.startsWith('models/')) return 'gemini';
  if (id.startsWith('gpt') || id.startsWith('o1') || id.startsWith('o3') || id.startsWith('o4')) return 'openai';
  if (id.startsWith('claude')) return 'claude';
  return 'unknown';
}
