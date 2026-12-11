'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

const EXTERNAL_BACKENDS = ['gemini', 'openai', 'claude'];

const MODELS = {
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-5.4-mini',
  claude: 'claude-haiku-4-5-20251001',
};

function createSandbox() {
  const sandbox = {
    console,
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    Promise,
    Map,
    Set,
    WeakMap,
    Error,
    Date,
    URL,
    TextEncoder,
    TextDecoder,
    structuredClone,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function loadScript(sandbox, relPath) {
  const filename = path.join(ROOT, relPath);
  const code = fs.readFileSync(filename, 'utf8');
  vm.runInContext(code, sandbox, { filename });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function savedConfig(mode, extra = {}) {
  return {
    enabled: true,
    targetLang: 'ja',
    mode,
    primary: 'chrome',
    fallback: EXTERNAL_BACKENDS.slice(),
    models: { ...MODELS },
    hideAds: false,
    hidePremiumUpsell: false,
    ...extra,
  };
}

function chromeSuccess(translated = 'クロム訳') {
  return { translated, sourceLang: 'en', backend: 'chrome' };
}

function installBackends(ns, handlers = {}) {
  const calls = [];
  const requests = [];

  function make(name) {
    return {
      async translate(req) {
        const entry = { backend: name, text: req && req.text, at: Date.now() };
        calls.push(name);
        requests.push(entry);
        if (typeof handlers[name] === 'function') return handlers[name](req, entry);
        return {
          translated: name + '訳',
          sourceLang: 'en',
          backend: name,
        };
      },
    };
  }

  ns.Backends = ns.Backends || {};
  for (const name of ['chrome', 'gemini', 'openai', 'claude']) {
    ns.Backends[name] = make(name);
  }
  return { calls, requests };
}

function externalCalls(calls) {
  return calls.filter((name) => name !== 'chrome');
}

// Arrays created inside a vm script have a different Array prototype, so
// assert.deepEqual rejects them even when the elements match.
function copyList(values) {
  return Array.from(values);
}

module.exports = {
  ROOT,
  EXTERNAL_BACKENDS,
  MODELS,
  createSandbox,
  loadScript,
  sleep,
  savedConfig,
  chromeSuccess,
  installBackends,
  externalCalls,
  copyList,
};
