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

function tweet(id, text = 'Hello from the timeline') {
  const element = { id };
  return {
    id,
    text,
    seenAt: 0,
    article: {
      querySelector(sel) {
        return sel === '[data-testid="tweetText"]' ? element : null;
      },
    },
  };
}

async function boot(initialConfig, chromeHandler) {
  const sandbox = createSandbox();
  const listeners = [];
  sandbox.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        if (!msg || msg.type !== 'tdx-translator-get-config') return;
        setTimeout(() => {
          sandbox.chrome.runtime.lastError = null;
          cb(initialConfig);
        }, 0);
      },
      onMessage: {
        addListener(fn) { listeners.push(fn); },
      },
    },
  };

  loadScript(sandbox, 'translator/router.js');
  loadScript(sandbox, 'translator/index.js');
  const ns = sandbox.TDXTranslator;

  const applied = [];
  let onTweetSeen = null;
  ns.ui = {
    isTranslated() { return false; },
    applyTranslation(_el, payload) { applied.push(payload); },
  };
  ns.Observer = {
    startObserver(handlers) { onTweetSeen = handlers.onTweetSeen; },
    stopObserver() {},
  };

  const seenConfigs = [];
  const backends = installBackends(ns, {
    chrome: chromeHandler || (async () => chromeSuccess()),
  });
  const original = ns.Router.translateRouted.bind(ns.Router);
  ns.Router.translateRouted = (input) => {
    seenConfigs.push(input.config);
    return original(input);
  };

  await ns.start();
  assert.equal(typeof onTweetSeen, 'function');
  assert.equal(listeners.length, 1);

  return {
    ns,
    applied,
    backends,
    seenConfigs,
    emit(config) {
      listeners[0]({ type: 'tdx-translator-config-updated', config });
    },
    see(id, text) {
      return onTweetSeen(tweet(id, text));
    },
  };
}

describe('startup config', () => {
  test('saved chrome-only + slow Chrome never calls external APIs', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const ctx = await boot(savedConfig('chrome-only', { primary: 'gemini' }), async () => {
      await gate;
      return chromeSuccess();
    });

    const pending = ctx.see('t-slow');
    await sleep(HEDGE_DELAY_MS + 120);

    assert.equal(ctx.seenConfigs.length, 1);
    assert.equal(ctx.seenConfigs[0].mode, 'chrome-only');
    assert.equal(ctx.seenConfigs[0].primary, 'chrome');
    assert.deepEqual(copyList(ctx.seenConfigs[0].fallback), []);
    assert.deepEqual(ctx.backends.calls, ['chrome']);
    assert.deepEqual(externalCalls(ctx.backends.calls), []);

    release();
    await pending;
    await sleep(0);
    assert.equal(ctx.applied.length, 1);
    assert.equal(ctx.applied[0].backend, 'chrome');
    assert.deepEqual(externalCalls(ctx.backends.calls), []);
  });

  test('saved chrome-only + failing Chrome never calls external APIs', async () => {
    const ctx = await boot(savedConfig('chrome-only'), async () => {
      throw new Error('Translator pair unavailable');
    });

    await ctx.see('t-fail');
    await sleep(HEDGE_DELAY_MS + 80);

    assert.equal(ctx.seenConfigs[0].mode, 'chrome-only');
    assert.deepEqual(copyList(ctx.seenConfigs[0].fallback), []);
    assert.deepEqual(ctx.backends.calls, ['chrome']);
    assert.deepEqual(externalCalls(ctx.backends.calls), []);
    assert.equal(ctx.applied.length, 0);
    assert.deepEqual(
      ctx.backends.requests.map((r) => r.backend),
      ['chrome'],
    );
  });

  test('saved hybrid still hedges when Chrome is slow and falls back when it fails', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let chromeMode = 'slow';
    const ctx = await boot(savedConfig('hybrid'), async () => {
      if (chromeMode === 'slow') {
        await gate;
        return chromeSuccess('遅い');
      }
      throw new Error('download failed');
    });

    const slow = ctx.see('t-hedge');
    await sleep(40);
    assert.deepEqual(ctx.backends.calls, ['chrome']);
    await sleep(HEDGE_DELAY_MS + 80);
    assert.ok(ctx.backends.calls.includes('gemini'));
    assert.ok(!ctx.backends.calls.includes('openai'));
    release();
    await slow;
    await sleep(0);
    assert.equal(ctx.applied.at(-1).backend, 'gemini');
    assert.equal(ctx.seenConfigs[0].mode, 'hybrid');
    assert.deepEqual(copyList(ctx.seenConfigs[0].fallback), ['gemini', 'openai', 'claude']);

    chromeMode = 'fail';
    const before = ctx.backends.calls.length;
    await ctx.see('t-fallback');
    await sleep(0);
    const phase = ctx.backends.calls.slice(before);
    assert.deepEqual(phase, ['chrome', 'gemini']);
    assert.equal(ctx.applied.at(-1).backend, 'gemini');
  });

  test('config with no mode keeps hybrid fallback behavior', async () => {
    const legacy = savedConfig('hybrid');
    delete legacy.mode;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const ctx = await boot(legacy, async () => {
      await gate;
      return chromeSuccess();
    });

    const pending = ctx.see('t-legacy');
    await sleep(HEDGE_DELAY_MS + 80);
    assert.equal(ctx.seenConfigs[0].mode, 'hybrid');
    assert.ok(ctx.backends.calls.includes('gemini'));
    release();
    await pending;
  });
});

describe('runtime config updates', () => {
  test('chrome-only and hybrid follow config-updated messages', async () => {
    let release = () => {};
    let chromeMode = 'fast';
    const ctx = await boot(savedConfig('hybrid'), async () => {
      if (chromeMode === 'slow') {
        await new Promise((resolve) => { release = resolve; });
      }
      if (chromeMode === 'fail') throw new Error('pair unavailable');
      return chromeSuccess('即時');
    });

    await ctx.see('t-fast');
    await sleep(HEDGE_DELAY_MS + 60);
    assert.deepEqual(ctx.backends.calls, ['chrome']);
    assert.equal(ctx.applied[0].backend, 'chrome');

    chromeMode = 'slow';
    let slowDone = ctx.see('t-slow-hybrid');
    await sleep(HEDGE_DELAY_MS + 80);
    assert.ok(ctx.backends.calls.includes('gemini'));
    release();
    await slowDone;
    await sleep(0);
    assert.equal(ctx.applied.at(-1).backend, 'gemini');

    const callsBeforeOnly = ctx.backends.calls.length;
    ctx.emit(savedConfig('chrome-only', { primary: 'openai', fallback: ['gemini', 'claude', 'openai'] }));
    chromeMode = 'slow';
    slowDone = ctx.see('t-slow-only');
    await sleep(HEDGE_DELAY_MS + 120);
    assert.deepEqual(ctx.backends.calls.slice(callsBeforeOnly), ['chrome']);
    assert.equal(ctx.seenConfigs.at(-1).mode, 'chrome-only');
    assert.deepEqual(copyList(ctx.seenConfigs.at(-1).fallback), []);
    assert.equal(ctx.seenConfigs.at(-1).primary, 'chrome');
    release();
    await slowDone;
    await sleep(0);
    assert.equal(ctx.applied.at(-1).backend, 'chrome');
    assert.deepEqual(externalCalls(ctx.backends.calls.slice(callsBeforeOnly)), []);

    const callsBeforeFail = ctx.backends.calls.length;
    chromeMode = 'fail';
    await ctx.see('t-fail-only');
    await sleep(HEDGE_DELAY_MS + 80);
    assert.deepEqual(ctx.backends.calls.slice(callsBeforeFail), ['chrome']);
    assert.equal(ctx.applied.length, 3);

    ctx.emit(savedConfig('hybrid'));
    chromeMode = 'fail';
    await ctx.see('t-fail-hybrid');
    await sleep(0);
    assert.equal(ctx.seenConfigs.at(-1).mode, 'hybrid');
    assert.deepEqual(copyList(ctx.seenConfigs.at(-1).fallback), ['gemini', 'openai', 'claude']);
    assert.equal(ctx.applied.at(-1).backend, 'gemini');
    assert.ok(ctx.backends.calls.includes('gemini'));
  });
});
