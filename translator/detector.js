// TDXTranslator.Detector — Chrome Built-in Language Detector API (Chrome 141+).
// Exposed as window.TDXTranslator.Detector.{ isAvailable, detectLanguage }.
// Fallbacks to Unicode-script heuristics if the API is missing.
//
// v0.4 perf: getDetector を Promise キャッシュに変更（race 解消）
//   失敗時は detectorPromise を破棄して次回再試行可能
//
// v0.5 perf: heuristicDetect が WASM (window.TDXTranslator.Wasm.detectScript) を
//   使えるなら即座に script class を取得し、そこから言語を推定する。
//   WASM 未起動 / 子 frame では従来 regex フォールバック（安全側）。

(function () {
  'use strict';

  window.TDXTranslator = window.TDXTranslator || {};
  const NS = window.TDXTranslator;

  let detectorPromise = null;

  async function isAvailable() {
    if (typeof self === 'undefined' || !('LanguageDetector' in self)) return false;
    try {
      if (typeof self.LanguageDetector.availability !== 'function') return true;
      const state = await self.LanguageDetector.availability();
      return state !== 'unavailable';
    } catch (_) {
      return false;
    }
  }

  function getDetector() {
    if (detectorPromise) return detectorPromise;
    detectorPromise = (async () => {
      if (!(await isAvailable())) return null;
      try {
        return await self.LanguageDetector.create();
      } catch (_) {
        return null;
      }
    })().catch(() => null)
       .then((det) => {
         if (!det) detectorPromise = null;
         return det;
       });
    return detectorPromise;
  }

  // WASM detect → script class → 代表言語 1 つ。Chrome LanguageDetector が確実に
  // 上位に来るので、ここは LanguageDetector が使えなかったときの最後の砦。
  // 注意: detectScript はあくまで script class なので、Latin → 必ず英語ではないが、
  //       その後の翻訳は targetLang への翻訳呼び出しなので「英語以外の Latin 系」も
  //       Chrome / paid backends が source 検出してくれる。実用上問題なし。
  function classToLang(cls) {
    switch (cls) {
      case 0: return 'en';   // Latin → 代表 en
      case 1: return 'ja';   // CJK → 代表 ja（zh/ko も含むが下流が再判定可能）
      case 2: return 'ru';   // Cyrillic
      case 3: return 'ar';   // Arabic
      default: return null;
    }
  }

  // フォールバック: WASM が使えないとき用の regex 版（旧実装）
  function heuristicDetectRegex(text) {
    const ranges = [
      { lang: 'ja', regex: /[\u3040-\u309F\u30A0-\u30FF]/ },
      { lang: 'ko', regex: /[\uAC00-\uD7AF\u1100-\u11FF]/ },
      { lang: 'zh', regex: /[\u4E00-\u9FFF]/ },
      { lang: 'ru', regex: /[\u0400-\u04FF]/ },
      { lang: 'ar', regex: /[\u0600-\u06FF]/ },
      { lang: 'th', regex: /[\u0E00-\u0E7F]/ },
      { lang: 'he', regex: /[\u0590-\u05FF]/ },
    ];
    for (const { lang, regex } of ranges) {
      if (regex.test(text)) return { language: lang, confidence: 0.6 };
    }
    if (/[A-Za-z]/.test(text)) return { language: 'en', confidence: 0.5 };
    return null;
  }

  function heuristicDetect(text) {
    // WASM が利用可能なら preferentially 使う（regex 7 個より高速）。
    // WASM ラッパは未起動時に null を返す（fallbackCalls カウンタ）。
    const wasm = NS.Wasm;
    if (wasm && typeof wasm.isSupported === 'function' && wasm.isSupported()) {
      const r = wasm.detectScript(text);
      if (r) {
        const lang = classToLang(r.class);
        if (lang) return { language: lang, confidence: 0.6 };
      }
      // WASM 結果が 'other' / null なら regex に落とす
    }
    return heuristicDetectRegex(text);
  }

  async function detectLanguage(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return null;

    const detector = await getDetector();
    if (detector) {
      try {
        const results = await detector.detect(trimmed);
        if (results && results.length > 0) {
          const top = results[0];
          const lang = top.detectedLanguage || top.language || null;
          const confidence = typeof top.confidence === 'number' ? top.confidence : 0;
          if (lang && lang !== 'und' && confidence >= 0.3) {
            return { language: lang, confidence };
          }
        }
      } catch (_) {
        // fall through to heuristic
      }
    }

    return heuristicDetect(trimmed);
  }

  NS.Detector = { isAvailable, detectLanguage };
})();
