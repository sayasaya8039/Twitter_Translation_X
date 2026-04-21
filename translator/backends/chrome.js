// TDXTranslator.Backends.chrome — Chrome Built-in Translator API (Chrome 141+).
// On-device; requires per-language-pair model download on first use.
// Unified contract: translate returns { translated, sourceLang, backend }, throws on error.
//
// v0.4 perf: pairCache を Promise キャッシュに変更。
//   旧実装は instance キャッシュで、同じ (src,tgt) ペアの翻訳が並走したとき
//   両方が self.Translator.create() を起動する race があった。
//   Promise キャッシュにすれば 1 回の create() を全 waiter が共有する。
//   失敗時は entry を削除して次回再試行可能に。

(function () {
  'use strict';

  window.TDXTranslator = window.TDXTranslator || {};
  const NS = window.TDXTranslator;
  NS.Backends = NS.Backends || {};

  // key: `${sourceLang}->${targetLang}` → Promise<Translator>
  const pairCache = new Map();

  function isSupported() {
    return typeof self !== 'undefined' && 'Translator' in self;
  }

  // availability 状態: 'available' | 'downloadable' | 'downloading' | 'unavailable'
  // downloadable/downloading は create() で DL 進行可能なので利用可扱い。
  async function getAvailabilityState(sourceLang, targetLang) {
    if (!isSupported()) return 'unavailable';
    if (!sourceLang || !targetLang || sourceLang === targetLang) return 'unavailable';
    try {
      if (typeof self.Translator.availability !== 'function') return 'available';
      return await self.Translator.availability({
        sourceLanguage: sourceLang,
        targetLanguage: targetLang,
      });
    } catch (_) {
      return 'unavailable';
    }
  }

  async function isAvailable(sourceLang, targetLang) {
    const state = await getAvailabilityState(sourceLang, targetLang);
    return state !== 'unavailable';
  }

  function getTranslator(sourceLang, targetLang) {
    const key = `${sourceLang}->${targetLang}`;
    const cached = pairCache.get(key);
    if (cached) return cached;
    // monitor で download 進行を購読（完了/失敗まで待つ）。
    // Translator.create() は downloadable/downloading 状態でも呼び出し可能で、
    // resolution 時点で言語ペアが ready になっている前提の API 仕様。
    const p = self.Translator.create({
      sourceLanguage: sourceLang,
      targetLanguage: targetLang,
      monitor(m) {
        if (m && typeof m.addEventListener === 'function') {
          m.addEventListener('downloadprogress', (e) => {
            // progress はログのみ、呼び出し側には非同期で伝播不要
            console.debug(`[TDX-Translator] chrome: pair ${sourceLang}->${targetLang} download ${Math.floor((e.loaded || 0) * 100)}%`);
          });
        }
      },
    }).catch((e) => {
      pairCache.delete(key);
      throw e;
    });
    pairCache.set(key, p);
    return p;
  }

  async function translate({ text, sourceLang, targetLang /*, model */ }) {
    if (!isSupported()) {
      throw new Error('Chrome Translator API is unavailable');
    }
    if (!text || !targetLang) {
      throw new Error('chrome: missing text/targetLang');
    }
    if (!sourceLang || sourceLang === 'und') {
      throw new Error('chrome: source language required');
    }
    if (sourceLang === targetLang) {
      return {
        translated: text,
        sourceLang,
        backend: 'chrome',
        usage: { modelId: 'chrome', inTokens: 0, outTokens: 0, success: true },
      };
    }

    const state = await getAvailabilityState(sourceLang, targetLang);
    if (state === 'unavailable') {
      throw new Error(`chrome: pair ${sourceLang}->${targetLang} unavailable`);
    }
    // downloadable / downloading は create() が DL を駆動する。Promise 解決まで待つ。
    if (state === 'downloadable' || state === 'downloading') {
      console.debug(`[TDX-Translator] chrome: pair ${sourceLang}->${targetLang} state=${state}, triggering download`);
    }

    const translator = await getTranslator(sourceLang, targetLang);
    const translated = await translator.translate(text);
    if (!translated || !translated.trim()) {
      throw new Error('chrome: empty translation');
    }
    return {
      translated: translated.trim(),
      sourceLang,
      backend: 'chrome',
      usage: { modelId: 'chrome', inTokens: 0, outTokens: 0, success: true },
    };
  }

  NS.Backends.chrome = { isAvailable, translate };
})();
