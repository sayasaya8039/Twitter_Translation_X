// TweetDeckX Fallback Translator - Entry Point
// 役割:
//   1. config を background 経由で取得 (chrome.runtime.sendMessage type:tdx-translator-get-config)
//   2. Observer を起動し、ツイート検出 → detector → cache → router → ui の流れを束ねる
//   3. 設定変更メッセージで config を更新
//
// 前提 namespace (全 translator/*.js は IIFE + window.TDXTranslator.* を使う):
//   window.TDXTranslator.Cache         ({ get(tweetId), set(tweetId, entry), prune(), del(tweetId), clear() })
//   window.TDXTranslator.Detector      ({ detectLanguage(text) -> {language,confidence}, isAvailable() })
//   window.TDXTranslator.Router        ({ translateRouted({text,sourceLang,targetLang,config}) -> {translated,sourceLang,backend,attempts}; 全失敗時 throw })
//   window.TDXTranslator.ui            ({ applyTranslation(element,{translatedText,originalText,backend}), isTranslated(element), revert(element), getOriginal(element) })
//   window.TDXTranslator.Observer      ({ startObserver({onTweetSeen,onTweetRemoved}), stopObserver() })
//   window.TDXTranslator.Backends.*    (chrome, gemini, openai, claude — router から利用)
//
// content.js から window.TDXTranslator.start() を呼ぶ（iframe 内のみ）。

(function () {
  'use strict';

  const NS = window.TDXTranslator = window.TDXTranslator || {};

  // usage namespace 保険: usage.js の load 失敗 / 旧 manifest キャッシュで
  // router 側 NS.usage.record(...) が undefined 参照で落ちないよう、
  // 同名スロットを no-op 実装で先に予約しておく（実体は usage.js が上書き）。
  // tech 実装に合わせて lowercase。
  if (!NS.usage) {
    NS.usage = {
      record: () => {},
      get: async () => ({ byModel: {}, total: { calls: 0, inTokens: 0, outTokens: 0, failures: 0, costUsd: 0 } }),
      reset: async () => {},
      PRICING: {},
    };
  }

  const TWEET_TEXT_SELECTOR = '[data-testid="tweetText"]';

  const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    targetLang: 'ja',
    // background.js の TDX_VALID_MODES と揃える。
    // 'chrome-only' は外部 API を一切使わない（fallback / hedging とも無効）。
    mode: 'hybrid', // 'chrome-only' | 'hybrid' | 'paid-first'
    primary: 'chrome',
    fallback: ['gemini', 'openai', 'claude'],
    models: {
      gemini: 'gemini-2.5-flash',
      openai: 'gpt-5.4-mini',
      claude: 'claude-haiku-4-5-20251001',
    },
  });

  const VALID_MODES = new Set(['chrome-only', 'hybrid', 'paid-first']);

  let config = null;
  let started = false;
  // tweetId → Promise（同じツイートの並行翻訳を抑止）
  const pendingRequests = new Map();

  function mergeConfig(incoming) {
    const src = incoming || {};
    // mode を落とすと「Chrome のみ」が storage に残っても翻訳経路へ届かない。
    // 不正値は hybrid（従来の primary + fallback）に戻す。
    const mode = VALID_MODES.has(src.mode) ? src.mode : DEFAULT_CONFIG.mode;
    return {
      enabled: src.enabled !== false,
      targetLang: src.targetLang || DEFAULT_CONFIG.targetLang,
      mode,
      primary: src.primary || DEFAULT_CONFIG.primary,
      fallback: Array.isArray(src.fallback) ? src.fallback.slice() : DEFAULT_CONFIG.fallback.slice(),
      models: Object.assign({}, DEFAULT_CONFIG.models, (src.models && typeof src.models === 'object') ? src.models : {}),
    };
  }

  // 設定 UI に保存された primary/fallback はそのまま残し、翻訳リクエストの
  // 時点で mode を適用する。ハイブリッドへ戻したときに順序を復元できる。
  function buildRouterConfig(cfg) {
    if (cfg.mode === 'chrome-only') {
      return {
        mode: 'chrome-only',
        primary: 'chrome',
        fallback: [],
        models: cfg.models,
      };
    }
    return {
      mode: cfg.mode,
      primary: cfg.primary,
      fallback: cfg.fallback.slice(),
      models: cfg.models,
    };
  }

  function loadConfig() {
    return new Promise((resolve) => {
      let settled = false;
      let timeoutId = null;
      const done = (cfg) => {
        if (settled) return;
        settled = true;
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        resolve(mergeConfig(cfg));
      };
      try {
        chrome.runtime.sendMessage({ type: 'tdx-translator-get-config' }, (resp) => {
          if (chrome.runtime.lastError) { done(null); return; }
          done(resp || null);
        });
      } catch (e) {
        done(null);
      }
      // background が応答しない / message listener 未登録のフォールバック
      timeoutId = setTimeout(() => done(null), 1500);
    });
  }

  function pickTranslatableElement(article) {
    // ui.applyTranslation はテキストが入るノードに作用する想定なので tweetText を優先
    if (!article) return null;
    const textEl = article.querySelector(TWEET_TEXT_SELECTOR);
    return textEl || article;
  }

  function normalizeLang(lang) {
    if (!lang || typeof lang !== 'string') return null;
    return lang.toLowerCase().split('-')[0];
  }

  async function handleTweetSeen(evt) {
    if (!config || !config.enabled) return;
    if (!evt || !evt.text || !evt.article) return;
    const { id, text, article, seenAt } = evt;
    const M = NS.Metrics;
    const metricsOn = !!(M && M.isEnabled && M.isEnabled());
    const t0 = (metricsOn && typeof seenAt === 'number') ? seenAt : 0;

    const UI = NS.ui || NS.UI;
    const Cache = NS.Cache;
    const Detector = NS.Detector;
    const Router = NS.Router;
    if (!UI || !Router) return; // 必須モジュール未ロード

    const element = pickTranslatableElement(article);
    if (!element) return;

    try {
      if (typeof UI.isTranslated === 'function' && UI.isTranslated(element)) return;

      // 1. cache lookup（tweetId キー）。ただし targetLang が一致する場合のみ採用。
      // cache schema: { text, sourceLang, targetLang, backend, ts }（原文は保持しない）
      // → originalText は observer が DOM から抽出した最新の text をそのまま使う
      if (Cache && typeof Cache.get === 'function') {
        const tLookup = metricsOn ? performance.now() : 0;
        try {
          const cached = await Cache.get(id);
          if (tLookup) M.measure('tdx-cache-lookup', tLookup);
          const isHit = !!(cached && cached.text && cached.targetLang === config.targetLang);
          if (metricsOn) M.record('cacheHit', isHit);
          if (isHit) {
            UI.applyTranslation(element, {
              translatedText: cached.text,
              originalText: text,
              backend: cached.backend || 'cache',
            });
            if (t0) M.measure('tdx-translate-done', t0);
            return;
          }
        } catch (e) {
          if (tLookup) M.measure('tdx-cache-lookup', tLookup);
          if (metricsOn) M.record('cacheHit', false);
          /* cache miss/error は先に進む */
        }
      }

      // 2. detectLanguage — targetLang と一致（または自信度低）ならスキップ
      let detected = null;
      if (Detector && typeof Detector.detectLanguage === 'function') {
        const tDet = metricsOn ? performance.now() : 0;
        try {
          detected = await Detector.detectLanguage(text);
        } catch (e) { detected = null; }
        if (tDet) M.measure('tdx-detect-lang', tDet);
      }
      const sourceLang = detected && detected.language ? detected.language : null;
      const srcNorm = normalizeLang(sourceLang);
      const tgtNorm = normalizeLang(config.targetLang);
      if (srcNorm && tgtNorm && srcNorm === tgtNorm) return;
      // detector が 'und' を返した場合は翻訳を試みる（取りこぼし救出の方針）

      // 3. 並行リクエスト抑止
      if (pendingRequests.has(id)) return;

      // 検出中にモードが切り替わっていても、呼び出し直前の config を使う。
      const routerConfig = buildRouterConfig(config);

      const p = Router.translateRouted({
        text,
        sourceLang: sourceLang || undefined,
        targetLang: config.targetLang,
        config: routerConfig,
      }).then(async (result) => {
        if (!result || !result.translated) return;
        // router は backend:'noop' を返すことがある（src==tgt の即時返し）
        if (!result.backend || result.backend === 'noop') return;
        // 翻訳結果が原文と同一ならスキップ（無駄な UI 書換防止）
        if (result.translated.trim() === text.trim()) return;

        // 4. cache set — set(tweetId, { text, sourceLang, targetLang, backend, ts })
        if (Cache && typeof Cache.set === 'function') {
          try {
            await Cache.set(id, {
              text: result.translated,
              sourceLang: result.sourceLang || sourceLang || null,
              targetLang: config.targetLang,
              backend: result.backend,
              ts: Date.now(),
            });
          } catch (e) { /* swallow */ }
        }
        // 5. UI 反映
        UI.applyTranslation(element, {
          translatedText: result.translated,
          originalText: text,
          backend: result.backend,
        });
        if (t0) M.measure('tdx-translate-done', t0);
      }).catch((e) => {
        if (e && e.message) {
          // 設定不備 / Chrome 言語ペア未 DL など「想定内の失敗」は debug に降格。
          // ネットワーク / 認証 / API 側のサーバーエラーなど想定外のみ warn。
          const msg = e.message;
          const isKnownMisconfig =
            msg.includes('API key not set') ||
            msg.includes('pair') && msg.includes('unavailable') ||
            msg.includes('all backends failed') && (
              msg.includes('API key not set') || msg.includes('unavailable')
            );
          if (isKnownMisconfig) {
            console.debug('[TDX-Translator] translate skipped:', msg);
          } else {
            console.warn('[TDX-Translator] translate failed:', msg);
          }
        }
      }).finally(() => {
        pendingRequests.delete(id);
      });

      pendingRequests.set(id, p);
    } catch (e) {
      console.warn('[TDX-Translator] handleTweetSeen error:', e && e.message);
    }
  }

  function handleTweetRemoved(_evt) {
    // 仮想リストで article が破棄されても、cache は tweetId で永続化されている。
    // 再登場時に handleTweetSeen で cache hit → 即復元される。
  }

  function attachConfigListener() {
    try {
      chrome.runtime.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'tdx-translator-config-updated') {
          const next = mergeConfig(msg.config);
          const wasEnabled = !!(config && config.enabled);
          config = next;
          if (!next.enabled && wasEnabled) {
            stopInternal();
          } else if (next.enabled && !started) {
            start();
          }
        }
      });
    } catch (e) { /* 許可がなければ noop */ }
  }

  async function start() {
    if (started) return;
    started = true;

    if (!config) config = await loadConfig();
    attachConfigListener();

    if (!config.enabled) {
      started = false;
      return;
    }

    // cache の TTL prune を非同期で fire-and-forget
    if (NS.Cache && typeof NS.Cache.prune === 'function') {
      Promise.resolve().then(() => {
        try { NS.Cache.prune(); } catch (e) {}
      });
    }

    if (!NS.Observer || typeof NS.Observer.startObserver !== 'function') {
      console.warn('[TDX-Translator] Observer not loaded');
      started = false;
      return;
    }

    NS.Observer.startObserver({
      onTweetSeen: handleTweetSeen,
      onTweetRemoved: handleTweetRemoved,
    });
  }

  function stopInternal() {
    if (NS.Observer && typeof NS.Observer.stopObserver === 'function') {
      try { NS.Observer.stopObserver(); } catch (e) {}
    }
    pendingRequests.clear();
    started = false;
  }

  NS.start = start;
  NS.stop = stopInternal;
  NS.isStarted = () => started;
  NS.DEFAULT_CONFIG = DEFAULT_CONFIG;
})();
