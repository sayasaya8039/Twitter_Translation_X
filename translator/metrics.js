// TDXTranslator.Metrics — Performance.mark/measure 集計レイヤー + cross-realm bridge.
//
// 契約 (leader 確定 2026-04-17):
//   window.TDXTranslator.Metrics.{ snapshot, reset, exportJSON, record,
//                                   mark, measure, measureBetween,
//                                   setEnabled, isEnabled }
//
// snapshot() 返却シェイプ (ui sparkline / diagnostics 用):
//   {
//     translate: {
//       samples: [ms, ...],                              // 全 provider 統合 ring buffer (max 60、新→古)
//       byProvider: { chrome: {p50,p95,p99,count}, ... },
//       all: { p50, p95, p99, count }
//     },
//     wasmDetect: { samples, p50, p95, count },
//     cacheLookup: { samples, p50, p95, count },
//     cacheHit: { rate, hits, total },
//     wasmLoad: { ms }                                    // 単発値（init 時 1 回計測）
//   }
//
// Performance.mark/measure 命名 (DevTools Performance panel に表示):
//   tdx-translate-<provider>   chrome / gemini / openai / claude
//   tdx-wasm-detect            WASM detectScript 呼び出し
//   tdx-cache-lookup           IndexedDB get（単発）
//   tdx-wasm-load              WASM instantiate (init)
//
// Cross-realm bridge:
//   chrome.runtime.onMessage で type:'tdx-metrics-read' に応答
//   → { ok: true, metrics: snapshot() }
//   deck.html (extension page realm) から content script realm の metrics を pull する経路。
//
// Zero-overhead toggle: setEnabled(false) で計装側 isEnabled() ガードがすべて短絡する。

(function () {
  'use strict';

  const NS = window.TDXTranslator = window.TDXTranslator || {};

  const RING_SIZE = 60;
  const PREFIX = 'tdx-';
  const STORAGE_KEY = 'tdx-translator-metrics';
  const STORAGE_FLUSH_MS = 5000;

  // prod default: enabled。setEnabled(false) で完全停止可能（zero-overhead 復帰）。
  // ui からは chrome.runtime.onMessage 'tdx-metrics-set-enabled' で切替（実装は将来）。
  let enabled = true;
  let storageTimer = null;

  // 契約シェイプに直結する 3 系統 ring buffer + 集計
  // ring は新→古順を維持するため push 時に unshift 相当の操作を取らず、
  // 円環書き込み + read 時に逆走で並べ替える。
  function makeRing() {
    return { buf: new Array(RING_SIZE).fill(0), head: 0, count: 0 };
  }
  function ringPush(r, v) {
    r.buf[r.head] = v;
    r.head = (r.head + 1) % RING_SIZE;
    if (r.count < RING_SIZE) r.count += 1;
  }
  // 新→古 (head の 1 つ手前から逆走)
  function ringSamples(r) {
    const out = [];
    if (r.count === 0) return out;
    let idx = (r.head - 1 + RING_SIZE) % RING_SIZE;
    for (let i = 0; i < r.count; i++) {
      out.push(r.buf[idx]);
      idx = (idx - 1 + RING_SIZE) % RING_SIZE;
    }
    return out;
  }

  // provider 統合 + provider 別
  const translateAll = makeRing();
  const translateByProvider = new Map(); // name -> ring
  const wasmDetectRing = makeRing();
  const cacheLookupRing = makeRing();

  // 単発値
  let wasmLoadMs = null;

  // cache hit / miss
  let cacheHits = 0;
  let cacheTotal = 0;

  function getProviderRing(name) {
    let r = translateByProvider.get(name);
    if (!r) { r = makeRing(); translateByProvider.set(name, r); }
    return r;
  }

  // ---------------- quantile ----------------
  // count<3 は p99 undefined（leader 契約）
  function quantilesFromRing(r) {
    if (r.count === 0) return { p50: null, p95: null, p99: null, count: 0 };
    const samples = ringSamples(r).slice().sort((a, b) => a - b);
    const len = samples.length;
    const q = (p) => samples[Math.min(len - 1, Math.floor((len - 1) * p))];
    return {
      p50: q(0.50),
      p95: q(0.95),
      p99: len < 3 ? undefined : q(0.99),
      count: r.count,
    };
  }
  function quantilesWithSamples(r) {
    const q = quantilesFromRing(r);
    return {
      samples: ringSamples(r),
      p50: q.p50,
      p95: q.p95,
      count: q.count,
    };
  }

  // ---------------- Performance.* wrappers ----------------
  function safeMark(name) {
    try { performance.mark(name); } catch (_) { /* swallow */ }
  }
  function mark(name) {
    if (!enabled) return;
    safeMark(name.startsWith(PREFIX) ? name : PREFIX + name);
  }

  // measure(name, startTime) — name 規約に応じて ring に振り分け
  function measure(name, startTime) {
    if (!enabled) return;
    const fullName = name.startsWith(PREFIX) ? name : PREFIX + name;
    const dur = performance.now() - startTime;
    if (typeof dur !== 'number' || !isFinite(dur) || dur < 0) return;
    routeToRing(fullName, dur);
    try {
      performance.measure(fullName, { start: startTime, duration: dur });
    } catch (_) { /* options 未対応の古い browser → swallow */ }
  }

  function measureBetween(name, startMark, endMark) {
    if (!enabled) return;
    const fullName = name.startsWith(PREFIX) ? name : PREFIX + name;
    try {
      const m = performance.measure(fullName, startMark, endMark);
      if (m && typeof m.duration === 'number') routeToRing(fullName, m.duration);
    } catch (_) { /* mark 不在で throw する場合あり → swallow */ }
  }

  // record(category, value, meta) — count 系 / 単発値の内部 API
  // category:
  //   'cacheHit'   value: true/false  → hit/miss カウント
  //   'wasmLoad'   value: ms          → 単発値上書き
  function record(category, value, _meta) {
    if (!enabled) return;
    if (category === 'cacheHit') {
      cacheTotal += 1;
      if (value) cacheHits += 1;
      scheduleStorageFlush();
      return;
    }
    if (category === 'wasmLoad') {
      if (typeof value === 'number' && isFinite(value) && value >= 0) {
        wasmLoadMs = value;
      }
      scheduleStorageFlush();
      return;
    }
  }

  // ---------------- chrome.storage.local 書き込み ----------------
  // ui (deck.html / extension page realm) は
  //   chrome.storage.local.get('tdx-translator-metrics', cb)
  // で snapshot を pull する経路（leader 確定 storage-based pull 方針）。
  // value shape: { ts: number, snapshot: <snapshot()> }
  // 5 秒デバウンスで最新値を上書き。
  function scheduleStorageFlush() {
    if (!enabled) return;
    if (storageTimer) return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
    storageTimer = setTimeout(() => {
      storageTimer = null;
      flushToStorage();
    }, STORAGE_FLUSH_MS);
  }

  function flushToStorage() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      const payload = { ts: Date.now(), snapshot: snapshot() };
      chrome.storage.local.set({ [STORAGE_KEY]: payload });
    } catch (_) { /* swallow */ }
  }

  // measure 名 → ring 振り分け
  function routeToRing(fullName, dur) {
    if (fullName === 'tdx-wasm-detect') {
      ringPush(wasmDetectRing, dur);
      scheduleStorageFlush();
      return;
    }
    if (fullName === 'tdx-cache-lookup') {
      ringPush(cacheLookupRing, dur);
      scheduleStorageFlush();
      return;
    }
    if (fullName === 'tdx-wasm-load') {
      wasmLoadMs = dur;
      scheduleStorageFlush();
      return;
    }
    if (fullName.startsWith('tdx-translate-')) {
      const provider = fullName.slice('tdx-translate-'.length);
      if (!provider) return;
      ringPush(translateAll, dur);
      ringPush(getProviderRing(provider), dur);
      scheduleStorageFlush();
      return;
    }
    // それ以外（tdx-router-total / tdx-cache-set 等）は契約外なので
    // ring には載せない（DevTools には measure 残す）。
  }

  // ---------------- 契約 API ----------------
  function snapshot() {
    const byProvider = {};
    for (const [name, r] of translateByProvider) {
      const q = quantilesFromRing(r);
      byProvider[name] = {
        p50: q.p50,
        p95: q.p95,
        p99: q.p99,
        count: q.count,
      };
    }
    const allQ = quantilesFromRing(translateAll);
    return {
      translate: {
        samples: ringSamples(translateAll),
        byProvider,
        all: {
          p50: allQ.p50,
          p95: allQ.p95,
          p99: allQ.p99,
          count: allQ.count,
        },
      },
      wasmDetect: quantilesWithSamples(wasmDetectRing),
      cacheLookup: quantilesWithSamples(cacheLookupRing),
      cacheHit: {
        rate: cacheTotal === 0 ? 0 : cacheHits / cacheTotal,
        hits: cacheHits,
        total: cacheTotal,
      },
      wasmLoad: { ms: wasmLoadMs },
    };
  }

  function reset() {
    translateAll.buf.fill(0); translateAll.head = 0; translateAll.count = 0;
    translateByProvider.clear();
    wasmDetectRing.buf.fill(0); wasmDetectRing.head = 0; wasmDetectRing.count = 0;
    cacheLookupRing.buf.fill(0); cacheLookupRing.head = 0; cacheLookupRing.count = 0;
    cacheHits = 0;
    cacheTotal = 0;
    // wasmLoad は init 時の単発値なので reset しない（再 init は起きない前提）
  }

  function exportJSON() {
    try { return JSON.stringify(snapshot()); }
    catch (_) { return '{}'; }
  }

  function setEnabled(v) {
    enabled = !!v;
    if (!enabled && storageTimer) {
      clearTimeout(storageTimer);
      storageTimer = null;
    }
  }
  function isEnabled() { return enabled; }

  // ---------------- Cross-realm bridge ----------------
  // deck.html (extension page realm) から
  //   chrome.runtime.sendMessage({type:'tdx-metrics-read'}, callback)
  // で snapshot を pull する経路。
  // top frame のみ listener 登録（iframe 多重登録回避）。
  try {
    const isTop = (function () { try { return window === window.top; } catch (_) { return false; } })();
    if (isTop && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'tdx-metrics-read') {
          try {
            sendResponse({ ok: true, metrics: snapshot() });
          } catch (e) {
            sendResponse({ ok: false, error: (e && e.message) || String(e) });
          }
          return true; // async sendResponse 保持
        }
        if (msg.type === 'tdx-metrics-reset') {
          try { reset(); sendResponse({ ok: true }); }
          catch (e) { sendResponse({ ok: false, error: (e && e.message) || String(e) }); }
          return true;
        }
      });
    }
  } catch (_) { /* 拡張外 / 権限なし → no-op */ }

  NS.Metrics = {
    snapshot,
    reset,
    exportJSON,
    record,
    mark,
    measure,
    measureBetween,
    setEnabled,
    isEnabled,
  };
})();
