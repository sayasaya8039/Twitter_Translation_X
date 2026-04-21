// TDXTranslator.usage — Per-model token/cost telemetry for translation backends.
// IIFE + window.TDXTranslator.usage namespace (lowercase per leader contract).
//
// API:
//   usage.record(modelId, inTokens, outTokens, success)
//     → Promise<void>. 50ms debounce で chrome.storage.local へ集約書き込み。
//   usage.get()
//     → { byModel: { <modelId>: { calls, inTokens, outTokens, failures, costUsd } }, total: {...} }
//   usage.reset()
//     → 累積クリア（pending delta も破棄）
//   usage.PRICING  → readonly pricing table
//
// Storage shape (chrome.storage.local['tdx-translator-usage']):
//   { byModel: { <modelId>: { calls, inTokens, outTokens, failures, costUsd } } }
//
// v0.4 perf: 旧実装は record() 毎に storage RMW を直列化していた。
//   → pending Map に蓄積 → 50ms debounce で 1 回の RMW にまとめる。
//   ピーク時 200-500 ops/min を 20 ops/min 以下に削減。
//
// Pricing note:
//   Gemini 3.1 Pro は >200k prompt、gpt-5.4 は >272k で料金倍化するが、
//   本アプリの翻訳用途では prompt は通常 <500 tokens のため単一レートで固定。

(function () {
  'use strict';

  const NS = window.TDXTranslator = window.TDXTranslator || {};

  const STORAGE_KEY = 'tdx-translator-usage';
  const FLUSH_DEBOUNCE_MS = 50;

  const PRICING = Object.freeze({
    // Gemini 3.1 family (仕様書 ID)
    'gemini-3.1-flash':          { in: 0.50, out: 3.00  },
    'gemini-3.1-pro-preview':    { in: 2.00, out: 12.00 },
    // Gemini 3 family (alias fallback 先 — 料金は 3.1 系と同額で登録)
    'gemini-3-flash-preview':    { in: 0.50, out: 3.00  },
    'gemini-3-pro-preview':      { in: 2.00, out: 12.00 },
    // Gemini 2.5 family
    'gemini-2.5-flash':          { in: 0.30, out: 2.50  },
    'gemini-2.5-pro':            { in: 1.25, out: 10.00 },
    // OpenAI
    'gpt-5.4-nano':              { in: 0.20, out: 1.25  },
    'gpt-5.4-mini':              { in: 0.75, out: 3.00  },
    'gpt-5.4':                   { in: 2.50, out: 15.00 },
    // Anthropic
    'claude-haiku-4-5':          { in: 1.00, out: 5.00  },
    'claude-haiku-4-5-20251001': { in: 1.00, out: 5.00  },
    'claude-sonnet-4-6':         { in: 3.00, out: 15.00 },
    'claude-opus-4-7':           { in: 5.00, out: 25.00 },
  });

  function emptyEntry() {
    return { calls: 0, inTokens: 0, outTokens: 0, failures: 0, costUsd: 0 };
  }

  function storageArea() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        return chrome.storage.local;
      }
    } catch (_) { /* no-op */ }
    return null;
  }

  function loadStore() {
    return new Promise((resolve) => {
      const area = storageArea();
      if (!area) { resolve({ byModel: {} }); return; }
      try {
        area.get(STORAGE_KEY, (r) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve({ byModel: {} });
            return;
          }
          const raw = (r && r[STORAGE_KEY]) || {};
          const byModel = (raw && typeof raw.byModel === 'object' && raw.byModel !== null) ? raw.byModel : {};
          resolve({ byModel });
        });
      } catch (_) {
        resolve({ byModel: {} });
      }
    });
  }

  function saveStore(store) {
    return new Promise((resolve) => {
      const area = storageArea();
      if (!area) { resolve(); return; }
      try {
        area.set({ [STORAGE_KEY]: store }, () => {
          if (chrome.runtime && chrome.runtime.lastError) { /* swallow */ }
          resolve();
        });
      } catch (_) {
        resolve();
      }
    });
  }

  // ---------------- Debounced write path ----------------
  // pendingDeltas[modelId] = { calls, inTokens, outTokens, failures }
  // costUsd は flush 時に PRICING テーブルで再計算するので蓄積しない。
  let pendingDeltas = null;
  let flushTimer = null;
  // 書き込み中の Promise — 連続 flush が被らないように直列化
  let writeChain = Promise.resolve();

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushPendingDeltas();
    }, FLUSH_DEBOUNCE_MS);
  }

  function flushPendingDeltas() {
    if (!pendingDeltas) return writeChain;
    const deltas = pendingDeltas;
    pendingDeltas = null;
    writeChain = writeChain.then(async () => {
      const store = await loadStore();
      for (const key of Object.keys(deltas)) {
        const d = deltas[key];
        if (!store.byModel[key] || typeof store.byModel[key] !== 'object') {
          store.byModel[key] = emptyEntry();
        }
        const e = store.byModel[key];
        e.calls     = (e.calls     || 0) + (d.calls     || 0);
        e.failures  = (e.failures  || 0) + (d.failures  || 0);
        e.inTokens  = (e.inTokens  || 0) + (d.inTokens  || 0);
        e.outTokens = (e.outTokens || 0) + (d.outTokens || 0);
        const p = PRICING[key];
        if (p) {
          const addCost =
            ((d.inTokens || 0) / 1e6) * p.in +
            ((d.outTokens || 0) / 1e6) * p.out;
          e.costUsd = (e.costUsd || 0) + addCost;
        }
      }
      await saveStore(store);
    }).catch(() => { /* swallow — telemetry is best-effort */ });
    return writeChain;
  }

  function record(modelId, inTokens, outTokens, success) {
    const key = (typeof modelId === 'string' && modelId) ? modelId : '(unknown)';
    const inT  = Number(inTokens)  || 0;
    const outT = Number(outTokens) || 0;
    const ok   = success !== false;

    if (!pendingDeltas) pendingDeltas = Object.create(null);
    if (!pendingDeltas[key]) {
      pendingDeltas[key] = { calls: 0, inTokens: 0, outTokens: 0, failures: 0 };
    }
    const d = pendingDeltas[key];
    d.calls    += 1;
    if (!ok) d.failures += 1;
    d.inTokens  += inT;
    d.outTokens += outT;

    scheduleFlush();
    // 呼び出し側 (router.js:62) は Promise.resolve(...) で包んで catch するため
    // 同期返しでも問題ないが、await 互換のため Promise を返す。
    return Promise.resolve();
  }

  async function get() {
    // 保留中 delta を flush してから最新を返す（UI 読み出しで反映を保証）
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    await flushPendingDeltas();
    const store = await loadStore();
    const byModel = store.byModel || {};
    const total = emptyEntry();
    for (const k of Object.keys(byModel)) {
      const e = byModel[k] || {};
      total.calls     += Number(e.calls)     || 0;
      total.inTokens  += Number(e.inTokens)  || 0;
      total.outTokens += Number(e.outTokens) || 0;
      total.failures  += Number(e.failures)  || 0;
      total.costUsd   += Number(e.costUsd)   || 0;
    }
    return { byModel, total };
  }

  async function reset() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingDeltas = null;
    writeChain = writeChain.then(() => saveStore({ byModel: {} })).catch(() => {});
    await writeChain;
  }

  NS.usage = { record, get, reset, PRICING };
})();
