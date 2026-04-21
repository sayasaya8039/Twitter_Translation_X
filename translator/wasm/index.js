// TDXTranslator.Wasm — main-thread WASM wrapper for translator/wasm/probe.wasm.
// Exposed as window.TDXTranslator.Wasm.{ isReady, detectScript, fnv1a32, isAllAscii,
//                                         spawnWorker, getStats, isSupported }.
//
// 設計理由:
//   detector.js / cache.js が呼ぶ compute は 1 関数 1μs オーダー。Worker 経由で
//   postMessage round-trip (~50-200μs) を挟むと むしろ遅くなる。
//   よって WASM 自体は main thread に instantiate して同期呼び出しを提供。
//   Worker (worker.js) は将来の batch IndexedDB / 重処理用に別途 spawnWorker()
//   経由で起動できるようにする（オンデマンド）。
//
// instantiate cold start ~5-15ms。`await isReady()` で完了を待つ。
// 未対応ブラウザ / fetch 失敗時は isSupported() が false を返し、各 fn は null を返す。

(function () {
  'use strict';

  const NS = window.TDXTranslator = window.TDXTranslator || {};

  // top frame のみインスタンス化（iframe 大量で WASM N 個を避ける）。
  // ただし all_frames=true で content script は iframe 内でも動くため、
  // window === window.top チェックで判別。
  const IS_TOP_FRAME = (() => {
    try { return window === window.top; } catch (_) { return false; }
  })();

  let mod = null;
  let memU8 = null;
  let readyResolve = null;
  let readyReject = null;
  const readyPromise = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });
  let supported = true;

  const stats = {
    instantiateMs: null,
    detectCalls: 0,
    hashCalls: 0,
    asciiCalls: 0,
    fallbackCalls: 0, // WASM 未起動で同期 null 返却した回数
  };

  function getWasmUrl() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
        return chrome.runtime.getURL('translator/wasm/probe.wasm');
      }
    } catch (_) { /* not in extension */ }
    return null;
  }

  async function init() {
    const url = getWasmUrl();
    if (!url || typeof WebAssembly === 'undefined') {
      supported = false;
      readyResolve(false);
      return;
    }
    const t0 = performance.now();
    try {
      let inst;
      try {
        const r = await WebAssembly.instantiateStreaming(fetch(url), {});
        inst = r.instance;
      } catch (_) {
        // instantiateStreaming が MIME エラーで落ちることがある → fallback
        const resp = await fetch(url);
        const buf = await resp.arrayBuffer();
        const r = await WebAssembly.instantiate(buf, {});
        inst = r.instance;
      }
      mod = inst.exports;
      if (!mod || typeof mod.detectScript !== 'function') {
        throw new Error('probe.wasm exports missing');
      }
      memU8 = new Uint8Array(mod.memory.buffer);
      stats.instantiateMs = performance.now() - t0;
      try {
        const M = NS.Metrics;
        if (M && M.record) M.record('wasmLoad', stats.instantiateMs);
        if (M && M.measure) M.measure('tdx-wasm-load', t0);
      } catch (_) { /* metrics 未ロード時は noop */ }
      readyResolve(true);
    } catch (e) {
      supported = false;
      readyReject(e);
      // 念のため readyPromise を resolve(false) も併発させる（呼び出し側が boolean 判定）
      try { readyResolve(false); } catch (_) {}
    }
  }

  function isReady() {
    return readyPromise.catch(() => false);
  }
  function isSupported() {
    return supported && mod !== null;
  }

  // 文字列を WASM linear memory に書き込んで {ptr, len} を返す。
  // memory grow が起きると memU8 が古くなるので毎回再取得。
  function writeStringToWasm(text) {
    const enc = new TextEncoder().encode(text);
    const ptr = mod.alloc(enc.length);
    if (ptr === 0) return null;
    // memory が grow されている可能性があるので再取得
    if (memU8.buffer !== mod.memory.buffer) {
      memU8 = new Uint8Array(mod.memory.buffer);
    }
    memU8.set(enc, ptr);
    return { ptr, len: enc.length };
  }

  function detectScript(text) {
    if (!isSupported() || typeof text !== 'string' || !text) {
      stats.fallbackCalls += 1;
      return null;
    }
    const buf = writeStringToWasm(text);
    if (!buf) { stats.fallbackCalls += 1; return null; }
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const cls = mod.detectScript(buf.ptr, buf.len);
      stats.detectCalls += 1;
      // -1 invalid, 0..4 class
      if (cls < 0) return null;
      const labels = ['latin', 'cjk', 'cyrillic', 'arabic', 'other'];
      return { class: cls, label: labels[cls] || 'other' };
    } finally {
      mod.reset_alloc();
      if (t0) M.measure('tdx-wasm-detect', t0);
    }
  }

  function fnv1a32(text) {
    if (!isSupported() || typeof text !== 'string' || !text) {
      stats.fallbackCalls += 1;
      return null;
    }
    const buf = writeStringToWasm(text);
    if (!buf) { stats.fallbackCalls += 1; return null; }
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const h = mod.fnv1a32(buf.ptr, buf.len);
      stats.hashCalls += 1;
      return h >>> 0;
    } finally {
      mod.reset_alloc();
      if (t0) M.measure('tdx-wasm-fnv1a32', t0);
    }
  }

  function isAllAscii(text) {
    if (!isSupported() || typeof text !== 'string') {
      stats.fallbackCalls += 1;
      return null;
    }
    if (text.length === 0) return true;
    const buf = writeStringToWasm(text);
    if (!buf) { stats.fallbackCalls += 1; return null; }
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const r = mod.isAllAscii(buf.ptr, buf.len);
      stats.asciiCalls += 1;
      return r === 1;
    } finally {
      mod.reset_alloc();
      if (t0) M.measure('tdx-wasm-isAllAscii', t0);
    }
  }

  // Worker は重処理用にオンデマンド起動。基本は呼ばない（main thread WASM で十分）。
  // 用途例: 大量バッチ hash, 将来の IndexedDB Worker offload。
  let workerInstance = null;
  let workerReadyPromise = null;
  function spawnWorker() {
    if (workerInstance) return workerReadyPromise;
    try {
      const url = chrome.runtime.getURL('translator/wasm/worker.js');
      workerInstance = new Worker(url);
    } catch (e) {
      workerReadyPromise = Promise.resolve(null);
      return workerReadyPromise;
    }
    workerReadyPromise = new Promise((resolve) => {
      const onReady = (e) => {
        if (e && e.data && e.data.type === 'ready') {
          workerInstance.removeEventListener('message', onReady);
          resolve(workerInstance);
        } else if (e && e.data && e.data.type === 'fatal') {
          workerInstance.removeEventListener('message', onReady);
          workerInstance = null;
          resolve(null);
        }
      };
      workerInstance.addEventListener('message', onReady);
    });
    return workerReadyPromise;
  }

  function getStats() {
    return Object.assign({ supported, isTopFrame: IS_TOP_FRAME }, stats);
  }

  NS.Wasm = {
    isReady,
    isSupported,
    detectScript,
    fnv1a32,
    isAllAscii,
    spawnWorker,
    getStats,
  };

  // top frame のみで instantiate を起動。子 frame は同期 null フォールバック。
  // （iframe 内 detector は既存 regex heuristic で動作継続）
  if (IS_TOP_FRAME) {
    init();
  } else {
    supported = false;
    readyResolve(false);
  }
})();
