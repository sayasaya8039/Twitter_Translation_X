// TDXTranslator.Router — tries primary then fallback backends, returns first success.
// Exposed as window.TDXTranslator.Router.translateRouted.
//
// Contract:
//   translateRouted({ text, sourceLang, targetLang, config })
//     config = { mode, primary, fallback: [...], models: { gemini, openai, claude } }
//     mode === 'chrome-only' のときは order を ['chrome'] に固定する。
//     保存済み fallback / backendOrder / API キーがあっても外部 API は呼ばない
//     （失敗時フォールバックも 150ms hedging も起動しない）。
//   → { translated, sourceLang, backend, usage?, attempts: [{backend, ok, error?}] }
//   All-failure → throw new Error('all backends failed: ...')
//
// v0.4 perf:
//   - Semaphore(concurrency=4) で translateRouted 同時実行数を制限。
//     viewport entry burst で 30-50 並列 API 呼び出しが走るのを防ぎ、
//     レートリミット ヒット / 無駄な並行翻訳を回避する。
//   - Hedging: mode が chrome-only ではなく、order[0]==='chrome' かつ
//     fallback 1件以上のとき、Chrome を即発火 + 150ms 後に first-fallback
//     を並走させ、先着 success を採用する。Chrome モデルダウンロード待ちで
//     詰まるケースを回避（cold start で 1-3s 詰まる事例あり）。
//     chrome-only ではこのタイマー自体をセットしない。
//
// Usage telemetry: on each backend attempt (success OR failure), fire-and-forget
// NS.usage.record(modelId, inTokens, outTokens, success).
// If usage namespace is missing, recording is a no-op (backward compatible).

(function () {
  'use strict';

  window.TDXTranslator = window.TDXTranslator || {};
  const NS = window.TDXTranslator;

  const DEFAULT_PRIMARY = 'chrome';
  const DEFAULT_FALLBACK = ['gemini', 'openai', 'claude'];
  const DEFAULT_MODELS = {
    gemini: 'gemini-2.5-flash',
    openai: 'gpt-5.4-mini',
    claude: 'claude-haiku-4-5-20251001',
  };

  const HEDGE_DELAY_MS = 150;

  // ---------------- Concurrency semaphore ----------------
  // 翻訳パイプラインの in-flight 上限。超過分は FIFO で待機。
  const CONCURRENCY_LIMIT = 4;
  let inFlight = 0;
  const waitQueue = [];

  function acquire() {
    if (inFlight < CONCURRENCY_LIMIT) {
      inFlight++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waitQueue.push(resolve);
    });
  }

  function release() {
    const next = waitQueue.shift();
    if (next) {
      // 占有スロットを次の待機者に委譲（inFlight は据え置き）。
      next();
    } else {
      inFlight = Math.max(0, inFlight - 1);
    }
  }

  function uniqueOrder(items) {
    const seen = new Set();
    const out = [];
    for (const name of items || []) {
      if (!name || typeof name !== 'string' || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
    return out;
  }

  function isChromeOnly(config) {
    return !!(config && config.mode === 'chrome-only');
  }

  function buildOrder(config) {
    // 「Chrome のみ」は primary / fallback / legacy backendOrder より優先する。
    // 外部バックエンドを order に残すと、失敗時フォールバックに加えて
    // HEDGE_DELAY_MS 経過で hedging が外部 API を叩く。
    if (isChromeOnly(config)) return ['chrome'];

    // Accept the leader-contract shape { primary, fallback } and also the
    // legacy { backendOrder } shape used by older callers (Observer/Index).
    if (config && Array.isArray(config.backendOrder) && config.backendOrder.length) {
      return uniqueOrder(config.backendOrder);
    }
    const primary = (config && config.primary) || DEFAULT_PRIMARY;
    const fallback = (config && Array.isArray(config.fallback)) ? config.fallback : DEFAULT_FALLBACK;
    return uniqueOrder([primary, ...fallback]);
  }

  function getBackend(name) {
    const backends = NS.Backends || {};
    return backends[name];
  }

  function recordUsage(modelId, usage, ok) {
    const usageNS = NS.usage;
    if (!usageNS || typeof usageNS.record !== 'function') return;
    const u = usage || {};
    const id = (u.modelId && typeof u.modelId === 'string') ? u.modelId : (modelId || null);
    const inT  = Number(u.inTokens)  || 0;
    const outT = Number(u.outTokens) || 0;
    try {
      // fire-and-forget — any storage error must not break translation flow
      Promise.resolve(
        usageNS.record(id, inT, outT, !!ok)
      ).catch(() => {});
    } catch (_) { /* swallow */ }
  }

  // 単一 backend を試行し { ok, name, result?, error? } を返す（throw しない）。
  // 結果は呼び出し元が attempts と recordUsage に反映する。
  async function attemptBackend(name, input, models) {
    const backend = getBackend(name);
    if (!backend || typeof backend.translate !== 'function') {
      return { ok: false, name, modelId: null, error: 'backend not loaded', recordable: false };
    }
    const modelId = models[name] || null;
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      const result = await backend.translate({
        text: input.text,
        sourceLang: input.sourceLang || null,
        targetLang: input.targetLang,
        model: modelId,
      });
      if (result && result.translated && result.translated.trim()) {
        return { ok: true, name, modelId, result, recordable: true };
      }
      return { ok: false, name, modelId, error: 'empty result', recordable: true };
    } catch (e) {
      return {
        ok: false,
        name,
        modelId,
        error: (e && e.message) || String(e),
        recordable: true,
      };
    } finally {
      if (t0) M.measure('tdx-translate-' + name, t0);
    }
  }

  function commitAttempt(attempts, outcome) {
    attempts.push({ backend: outcome.name, ok: outcome.ok, error: outcome.ok ? undefined : outcome.error });
    if (outcome.recordable) {
      recordUsage(outcome.modelId, outcome.ok ? outcome.result.usage : null, outcome.ok);
    }
  }

  function buildSuccess(outcome, sourceLang, attempts) {
    const r = outcome.result;
    return {
      translated: r.translated.trim(),
      sourceLang: r.sourceLang || sourceLang || null,
      backend: r.backend || outcome.name,
      usage: r.usage || { modelId: outcome.modelId || outcome.name, inTokens: 0, outTokens: 0, success: true },
      attempts,
    };
  }

  async function trySerial(order, input, models, attempts) {
    for (const name of order) {
      const outcome = await attemptBackend(name, input, models);
      commitAttempt(attempts, outcome);
      if (outcome.ok) return outcome;
    }
    return null;
  }

  // Chrome + 1st-fallback の hedging。
  // - Chrome を即発火
  // - 150ms timer → 経過時点で 1st-fallback も並走開始
  // - 先着 success を返す。両方失敗なら null
  // - 残り fallback (order.slice(2)) は呼び出し元が serial で続行
  function tryHedgePair(chromeName, fallbackName, input, models, attempts) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let fallbackStarted = false;
      let chromeOutcome = null;
      let fallbackOutcome = null;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(outcome);
      };

      const startFallback = () => {
        if (fallbackStarted || settled) return;
        fallbackStarted = true;
        attemptBackend(fallbackName, input, models).then((outcome) => {
          fallbackOutcome = outcome;
          commitAttempt(attempts, outcome);
          if (outcome.ok) { finish(outcome); return; }
          // fallback 失敗 → chrome 結果待ち。chrome も決着済みなら null
          if (chromeOutcome) finish(null);
        });
      };

      // Chrome 発火
      attemptBackend(chromeName, input, models).then((outcome) => {
        chromeOutcome = outcome;
        commitAttempt(attempts, outcome);
        if (outcome.ok) { finish(outcome); return; }
        // chrome 失敗 → fallback がまだなら即起動
        if (!fallbackStarted) {
          startFallback();
        } else if (fallbackOutcome) {
          // 両方決着 → 失敗として戻す
          finish(null);
        }
      });

      // 150ms 後に hedge 起動
      timer = setTimeout(() => {
        timer = null;
        startFallback();
      }, HEDGE_DELAY_MS);
    });
  }

  async function translateRoutedImpl(input) {
    if (!input || typeof input !== 'object') {
      throw new Error('router: input object required');
    }
    const { text, sourceLang, targetLang } = input;
    const config = input.config || {};
    if (!text || typeof text !== 'string') {
      throw new Error('router: text required');
    }
    if (!targetLang || typeof targetLang !== 'string') {
      throw new Error('router: targetLang required');
    }
    if (sourceLang && sourceLang === targetLang) {
      return {
        translated: text,
        sourceLang,
        backend: 'noop',
        attempts: [{ backend: 'noop', ok: true }],
      };
    }

    const order = buildOrder(config);
    const models = { ...DEFAULT_MODELS, ...(config.models || {}) };
    const attempts = [];
    const job = { text, sourceLang, targetLang };

    if (isChromeOnly(config)) {
      // 保存済み fallback / backendOrder / API キーがあっても外部は呼ばない。
      // 失敗しても次のバックエンドへ進まず、150ms hedging タイマーも張らない。
      const winner = await trySerial(['chrome'], job, models, attempts);
      if (winner && winner.ok) return buildSuccess(winner, sourceLang, attempts);
    } else if (order.length >= 2 && order[0] === 'chrome') {
      // Hedging path: chrome が primary かつ fallback 1件以上。
      const hedged = await tryHedgePair(order[0], order[1], job, models, attempts);
      if (hedged && hedged.ok) {
        return buildSuccess(hedged, sourceLang, attempts);
      }
      // 残り fallback (index 2 以降) を serial に試す
      const remaining = order.slice(2);
      if (remaining.length > 0) {
        const tail = await trySerial(remaining, job, models, attempts);
        if (tail && tail.ok) return buildSuccess(tail, sourceLang, attempts);
      }
    } else {
      // 通常 serial（paid-first や chrome 以外が primary のとき）
      const winner = await trySerial(order, job, models, attempts);
      if (winner && winner.ok) return buildSuccess(winner, sourceLang, attempts);
    }

    const summary = attempts
      .filter((a) => !a.ok)
      .map((a) => `${a.backend}: ${a.error || 'unknown'}`)
      .join('; ');
    const err = new Error(`all backends failed: ${summary || 'no backends attempted'}`);
    err.attempts = attempts;
    throw err;
  }

  async function translateRouted(input) {
    await acquire();
    const M = NS.Metrics;
    const t0 = (M && M.isEnabled && M.isEnabled()) ? performance.now() : 0;
    try {
      return await translateRoutedImpl(input);
    } finally {
      release();
      if (t0) M.measure('tdx-router-total', t0);
    }
  }

  NS.Router = {
    translateRouted,
    _getConcurrencyState: () => ({ inFlight, waiting: waitQueue.length, limit: CONCURRENCY_LIMIT }),
  };
})();
