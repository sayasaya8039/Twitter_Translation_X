'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createSandbox, loadScript, copyList, sleep } = require('./sandbox');

function createChromeMock(initialStore = {}) {
  const store = structuredClone(initialStore);
  const messages = [];
  const onMessageListeners = [];
  const chrome = {
    action: { onClicked: { addListener() {} } },
    tabs: {
      async query() { return []; },
      sendMessage() { return Promise.resolve(); },
    },
    runtime: {
      lastError: null,
      getURL(p) { return 'chrome-extension://test/' + p; },
      openOptionsPage() {},
      sendMessage(msg, cb) {
        messages.push(structuredClone(msg));
        const p = Promise.resolve();
        if (typeof cb === 'function') p.then(() => cb());
        return p;
      },
      onMessage: {
        addListener(fn) { onMessageListeners.push(fn); },
      },
    },
    storage: {
      local: {
        get(keys, cb) {
          const result = {};
          if (typeof keys === 'string') {
            if (Object.prototype.hasOwnProperty.call(store, keys)) {
              result[keys] = structuredClone(store[keys]);
            }
          } else if (Array.isArray(keys)) {
            for (const key of keys) {
              if (Object.prototype.hasOwnProperty.call(store, key)) {
                result[key] = structuredClone(store[key]);
              }
            }
          }
          if (typeof cb === 'function') {
            cb(result);
            return;
          }
          return Promise.resolve(result);
        },
        set(items, cb) {
          for (const [key, value] of Object.entries(items)) {
            store[key] = structuredClone(value);
          }
          if (typeof cb === 'function') {
            cb();
            return;
          }
          return Promise.resolve();
        },
        remove(keys, cb) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete store[key];
          if (typeof cb === 'function') cb();
          else return Promise.resolve();
        },
      },
    },
  };
  return { chrome, store, messages, onMessageListeners };
}

function loadBackground(initialStore) {
  const mock = createChromeMock(initialStore);
  const sandbox = createSandbox();
  sandbox.chrome = mock.chrome;
  loadScript(sandbox, 'background.js');
  assert.equal(mock.onMessageListeners.length, 1);
  return mock;
}

function dispatch(listener, msg) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) reject(new Error('no sendResponse for ' + msg.type));
    }, 1000);
    const ret = listener(msg, {}, (resp) => {
      settled = true;
      clearTimeout(timer);
      resolve(resp);
    });
    if (ret !== true && !settled) {
      clearTimeout(timer);
      reject(new Error('listener did not keep the message channel open'));
    }
  });
}

describe('background config propagation', () => {
  test('selecting chrome-only is stored and returned without dropping the saved fallback list', async () => {
    const { onMessageListeners, store, messages } = loadBackground();
    const listener = onMessageListeners[0];

    const saved = await dispatch(listener, {
      type: 'tdx-translator-set-config',
      config: { mode: 'chrome-only' },
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.config.mode, 'chrome-only');
    assert.equal(saved.config.primary, 'chrome');
    assert.deepEqual(copyList(saved.config.fallback), ['gemini', 'openai', 'claude']);

    const stored = store['tdx-translator-config'];
    assert.equal(stored.mode, 'chrome-only');
    assert.deepEqual(copyList(stored.fallback), ['gemini', 'openai', 'claude']);

    // Broadcast runs after the storage write resolves and is not awaited by set-config.
    await sleep(0);
    const broadcast = messages.filter((m) => m.type === 'tdx-translator-config-updated');
    assert.equal(broadcast.length, 1);
    assert.equal(broadcast[0].config.mode, 'chrome-only');
    assert.deepEqual(copyList(broadcast[0].config.fallback), ['gemini', 'openai', 'claude']);

    const loaded = await dispatch(listener, { type: 'tdx-translator-get-config' });
    assert.equal(loaded.mode, 'chrome-only');
    assert.deepEqual(copyList(loaded.fallback), ['gemini', 'openai', 'claude']);
  });

  test('a restarted worker still loads a saved chrome-only mode', async () => {
    const first = loadBackground();
    await dispatch(first.onMessageListeners[0], {
      type: 'tdx-translator-set-config',
      config: {
        mode: 'chrome-only',
        primary: 'gemini',
        fallback: ['openai', 'claude'],
      },
    });

    const restarted = loadBackground({
      'tdx-translator-config': structuredClone(first.store['tdx-translator-config']),
    });
    const loaded = await dispatch(restarted.onMessageListeners[0], {
      type: 'tdx-translator-get-config',
    });
    assert.equal(loaded.mode, 'chrome-only');
    assert.equal(loaded.primary, 'gemini');
    assert.deepEqual(copyList(loaded.fallback), ['openai', 'claude']);
  });

  test('switching back to hybrid keeps the previously saved fallback order', async () => {
    const { onMessageListeners } = loadBackground();
    const listener = onMessageListeners[0];
    await dispatch(listener, {
      type: 'tdx-translator-set-config',
      config: { mode: 'chrome-only', fallback: ['claude', 'openai', 'gemini'] },
    });
    const hybrid = await dispatch(listener, {
      type: 'tdx-translator-set-config',
      config: { mode: 'hybrid' },
    });
    assert.equal(hybrid.config.mode, 'hybrid');
    assert.deepEqual(copyList(hybrid.config.fallback), ['claude', 'openai', 'gemini']);
  });
});
