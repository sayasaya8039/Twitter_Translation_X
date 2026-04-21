// TDXTranslator.Backends.claude — Anthropic Messages API via background.js proxy.
// Unified contract: isAvailable() queries background for key status.
// translate returns { translated, sourceLang, backend }, throws on error.

(function () {
  'use strict';

  window.TDXTranslator = window.TDXTranslator || {};
  const NS = window.TDXTranslator;
  NS.Backends = NS.Backends || {};

  const DEFAULT_MODEL = 'claude-haiku-4-5';
  const BACKEND_NAME = 'claude';
  const SYSTEM_PROMPT =
    'You are a translation engine. Translate input text preserving tone, idioms, and formatting. Output only the translation. No commentary, no quotes, no explanation.';

  // Snapshot ID → alias → latest ID への透過フォールバック。
  // モデルが古くなって 404/廃止された場合に自動切替。
  const CLAUDE_MODEL_ALIAS = {
    'claude-haiku-4-5-20251001': ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'claude-3-5-haiku-latest'],
    'claude-haiku-4-5':          ['claude-haiku-4-5', 'claude-3-5-haiku-latest'],
    'claude-sonnet-4-6':         ['claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-3-5-sonnet-latest'],
    'claude-opus-4-7':           ['claude-opus-4-7', 'claude-opus-4-6', 'claude-3-opus-latest'],
  };

  const aliasResolutionCache = new Map();

  function sendMessage(msg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(resp);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  async function isAvailable() {
    try {
      const resp = await sendMessage({ type: 'tdx-translator-get-key-status' });
      return !!(resp && resp.ok && resp.status && resp.status[BACKEND_NAME]);
    } catch (_) {
      return false;
    }
  }

  function buildPayload(text, sourceLang, targetLang, model) {
    const src = sourceLang && sourceLang !== 'und' ? sourceLang : 'the source language';
    return {
      model: model || DEFAULT_MODEL,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: `Translate from ${src} to ${targetLang}:\n\n${text}`,
        },
      ],
    };
  }

  function is404OrModelNotFound(err) {
    if (!err) return false;
    const msg = typeof err.message === 'string' ? err.message : String(err);
    const lower = msg.toLowerCase();
    const statusMatch = /\b(404|400)\b/.test(lower);
    const phraseMatch =
      lower.includes('not_found_error') ||
      lower.includes('invalid_request_error') ||
      lower.includes('model') && (lower.includes('not found') || lower.includes('does not exist') || lower.includes('deprecat'));
    return statusMatch || phraseMatch;
  }

  async function translateOnce(candidateModel, text, sourceLang, targetLang) {
    const payload = buildPayload(text, sourceLang, targetLang, candidateModel);
    const resp = await sendMessage({
      type: 'tdx-translator-proxy',
      provider: BACKEND_NAME,
      model: candidateModel,
      payload,
    });
    if (!resp || !resp.ok) {
      const err = new Error((resp && resp.error) || 'claude proxy failed');
      if (resp && typeof resp.status !== 'undefined') err.status = resp.status;
      throw err;
    }
    const out = resp.body?.content?.[0]?.text;
    if (!out || !out.trim()) throw new Error('claude: empty response');
    const u = resp.body?.usage || {};
    const inTokens  = Number(u.input_tokens)  || 0;
    const outTokens = Number(u.output_tokens) || 0;
    return { translatedText: out.trim(), inTokens, outTokens };
  }

  async function translateWithFallback(requestedModel, text, sourceLang, targetLang) {
    const baseChain = CLAUDE_MODEL_ALIAS[requestedModel] || [requestedModel || DEFAULT_MODEL];

    const cached = aliasResolutionCache.get(requestedModel);
    if (cached) {
      try {
        const r = await translateOnce(cached, text, sourceLang, targetLang);
        return { ...r, actualModel: cached };
      } catch (e) {
        if (!is404OrModelNotFound(e)) throw e;
        aliasResolutionCache.delete(requestedModel);
      }
    }

    let lastError;
    for (const candidate of baseChain) {
      try {
        const r = await translateOnce(candidate, text, sourceLang, targetLang);
        aliasResolutionCache.set(requestedModel, candidate);
        if (candidate !== requestedModel) {
          console.debug(
            `[TDX-Translator] Claude model "${requestedModel}" resolved to "${candidate}" (alias fallback)`
          );
        }
        return { ...r, actualModel: candidate };
      } catch (e) {
        if (!is404OrModelNotFound(e)) throw e;
        console.debug(
          `[TDX-Translator] Claude model "${candidate}" unavailable, trying next in chain...`
        );
        lastError = e;
      }
    }
    throw lastError || new Error('claude: all alias candidates failed');
  }

  async function translate({ text, sourceLang, targetLang, model }) {
    if (!text || !targetLang) {
      throw new Error('claude: missing text/targetLang');
    }

    const requestedModel = model || DEFAULT_MODEL;
    const { translatedText, inTokens, outTokens, actualModel } =
      await translateWithFallback(requestedModel, text, sourceLang, targetLang);

    return {
      translated: translatedText,
      sourceLang: sourceLang || null,
      backend: BACKEND_NAME,
      actualModel,
      usage: { modelId: actualModel, inTokens, outTokens, success: true },
    };
  }

  NS.Backends.claude = { isAvailable, translate };
})();
