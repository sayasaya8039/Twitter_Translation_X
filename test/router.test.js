'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createSandbox,
  loadScript,
  sleep,
  savedConfig,
  chromeSuccess,
  installBackends,
  externalCalls,
  copyList,
} = require('./sandbox');

const HEDGE_DELAY_MS = 150;

function loadRouter() {
  const sandbox = createSandbox();
  const delays = [];
  const realSetTimeout = sandbox.setTimeout;
  const realClearTimeout = sandbox.clearTimeout;
  sandbox.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return realSetTimeout(fn, ms, ...args);
  };
  sandbox.clearTimeout = (id) => realClearTimeout(id);
  loadScript(sandbox, 'translator/router.js');
  return { sandbox, delays, router: sandbox.TDXTranslator.Router };
}

function route(router, config, extra = {}) {
  return router.translateRouted({
    text: extra.text || 'Hello from the timeline',
    sourceLang: extra.sourceLang || 'en',
    targetLang: extra.targetLang || 'ja',
    config,
  });
}

describe('router chrome-only', () => {
  test('slow Chrome (>150ms) does not call external backends or arm the hedge timer', async () => {
    const { sandbox, delays, router } = loadRouter();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const backends = installBackends(sandbox.TDXTranslator, {
      chrome: async () => {
        await gate;
        return chromeSuccess();
      },
    });

    const pending = route(router, {
      mode: 'chrome-only',
      primary: 'gemini',
      fallback: ['gemini', 'openai', 'claude'],
      backendOrder: ['chrome', 'gemini', 'openai', 'claude'],
      models: savedConfig('chrome-only').models,
    });

    await sleep(HEDGE_DELAY_MS + 120);
    assert.deepEqual(backends.calls, ['chrome']);
    assert.deepEqual(externalCalls(backends.calls), []);
    assert.equal(
      delays.filter((ms) => ms === HEDGE_DELAY_MS).length,
      0,
      'hedge timer must not be scheduled in chrome-only mode',
    );
    assert.deepEqual(
      backends.requests.filter((r) => r.backend !== 'chrome'),
      [],
    );

    release();
    const result = await pending;
    assert.equal(result.backend, 'chrome');
    assert.equal(result.translated, 'クロム訳');
    assert.deepEqual(copyList(result.attempts.map((a) => a.backend)), ['chrome']);
    assert.deepEqual(externalCalls(backends.calls), []);
  });

  test('failing Chrome does not fall back to external backends', async () => {
    const { sandbox, delays, router } = loadRouter();
    const backends = installBackends(sandbox.TDXTranslator, {
      chrome: async () => {
        throw new Error('pair unavailable');
      },
    });

    await assert.rejects(
      () => route(router, savedConfig('chrome-only')),
      (err) => {
        assert.match(err.message, /all backends failed/);
        assert.match(err.message, /chrome:/);
        assert.equal(err.attempts.length, 1);
        assert.equal(err.attempts[0].backend, 'chrome');
        assert.equal(err.attempts[0].ok, false);
        return true;
      },
    );

    await sleep(HEDGE_DELAY_MS + 80);
    assert.deepEqual(backends.calls, ['chrome']);
    assert.deepEqual(externalCalls(backends.calls), []);
    assert.equal(delays.filter((ms) => ms === HEDGE_DELAY_MS).length, 0);
    for (const req of backends.requests) {
      if (req.backend !== 'chrome') {
        assert.fail(`tweet text was sent to ${req.backend}`);
      }
    }
  });
});

describe('router hybrid fallback and hedging', () => {
  test('Chrome slower than 150ms hedges the first external backend only', async () => {
    const { sandbox, delays, router } = loadRouter();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const backends = installBackends(sandbox.TDXTranslator, {
      chrome: async () => {
        await gate;
        return chromeSuccess('遅いクロム訳');
      },
    });

    const started = Date.now();
    const pending = route(router, savedConfig('hybrid'));

    await sleep(40);
    assert.deepEqual(backends.calls, ['chrome']);

    const result = await Promise.race([
      pending,
      sleep(HEDGE_DELAY_MS + 200).then(() => {
        throw new Error('hedged translation did not finish; calls=' + backends.calls.join(','));
      }),
    ]);

    const gemini = backends.requests.find((r) => r.backend === 'gemini');
    assert.ok(gemini, 'gemini should be hedged in');
    assert.ok(gemini.at - started >= HEDGE_DELAY_MS - 40);
    assert.equal(result.backend, 'gemini');
    assert.equal(result.translated, 'gemini訳');
    assert.deepEqual(externalCalls(backends.calls), ['gemini']);
    assert.ok(delays.includes(HEDGE_DELAY_MS));

    release();
    await sleep(0);
  });

  test('fast Chrome success does not call external backends', async () => {
    const { sandbox, router } = loadRouter();
    const backends = installBackends(sandbox.TDXTranslator, {
      chrome: async () => chromeSuccess('即時'),
    });

    const result = await route(router, savedConfig('hybrid'));
    assert.equal(result.backend, 'chrome');
    assert.equal(result.translated, '即時');

    await sleep(HEDGE_DELAY_MS + 80);
    assert.deepEqual(backends.calls, ['chrome']);
    assert.deepEqual(externalCalls(backends.calls), []);
  });

  test('Chrome failure falls back to the next backends in order', async () => {
    const { sandbox, router } = loadRouter();
    const backends = installBackends(sandbox.TDXTranslator, {
      chrome: async () => {
        throw new Error('download failed');
      },
      gemini: async () => {
        throw new Error('Gemini API key not set');
      },
    });

    const result = await route(router, savedConfig('hybrid'));
    assert.equal(result.backend, 'openai');
    assert.equal(result.translated, 'openai訳');
    assert.deepEqual(backends.calls, ['chrome', 'gemini', 'openai']);
    assert.ok(!backends.calls.includes('claude'));
    assert.deepEqual(
      copyList(result.attempts.map((a) => a.backend)),
      ['chrome', 'gemini', 'openai'],
    );
  });

  test('missing mode keeps legacy hedging when a fallback list is present', async () => {
    const { sandbox, router } = loadRouter();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const backends = installBackends(sandbox.TDXTranslator, {
      chrome: async () => {
        await gate;
        return chromeSuccess();
      },
    });

    const pending = route(router, {
      primary: 'chrome',
      fallback: ['gemini', 'openai', 'claude'],
    });

    await sleep(HEDGE_DELAY_MS + 80);
    assert.ok(backends.calls.includes('gemini'));
    release();
    const result = await pending;
    assert.equal(result.backend, 'gemini');
  });
});
