// TDXTranslator.Backends.openai — OpenAI Chat Completions via background.js proxy.
// Unified contract: isAvailable() queries background for key status.
// translate returns { translated, sourceLang, backend }, throws on error.

(function () {
  'use strict';

  window.TDXTranslator = window.TDXTranslator || {};
  const NS = window.TDXTranslator;
  NS.Backends = NS.Backends || {};

  const DEFAULT_MODEL = 'gpt-5.4-mini';
  const BACKEND_NAME = 'openai';

  // 設定の model ID が 404 になった場合の alias chain。Gemini と同じ Option B パターン。
  // gpt-5.4-* ファミリは 2026 年前半リリースで、API 側が旧 ID を残しているかは不定のため
  // 安全策として 5.4 → 4.1 系へ後退できるようにする。
  const OPENAI_MODEL_ALIAS = {
    'gpt-5.4':      ['gpt-5.4', 'gpt-4.1', 'gpt-4o'],
    'gpt-5.4-mini': ['gpt-5.4-mini', 'gpt-4.1-mini', 'gpt-4o-mini'],
    'gpt-5.4-nano': ['gpt-5.4-nano', 'gpt-4.1-nano', 'gpt-4o-mini'],
  };

  // model ID → 実在確認済みの actualModel を記憶 (セッション内メモリのみ)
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

  function buildMessages(text, sourceLang, targetLang) {
    const src = sourceLang && sourceLang !== 'und' ? sourceLang : 'the source language';
    return [
      {
        role: 'system',
        content: 'You are a translation engine. Translate input text preserving tone, idioms, and formatting. Output only the translation. No commentary, no quotes, no explanation.',
      },
      {
        role: 'user',
        content: `Translate from ${src} to ${targetLang}:\n\n${text}`,
      },
    ];
  }

  function is404OrModelNotFound(err) {
    if (!err) return false;
    const msg = typeof err.message === 'string' ? err.message : String(err);
    const lower = msg.toLowerCase();
    const statusMatch = /\b(404|400)\b/.test(lower);
    const phraseMatch =
      lower.includes('model_not_found') ||
      lower.includes('model not found') ||
      lower.includes('does not exist') ||
      lower.includes('is not supported') ||
      lower.includes('invalid model') ||
      lower.includes('the model') && lower.includes('does not exist');
    return statusMatch || phraseMatch;
  }

  async function translateOnce(candidateModel, payloadBase) {
    const payload = { ...payloadBase, model: candidateModel };
    const resp = await sendMessage({
      type: 'tdx-translator-proxy',
      provider: BACKEND_NAME,
      model: candidateModel,
      payload,
    });
    if (!resp || !resp.ok) {
      const err = new Error((resp && resp.error) || 'openai proxy failed');
      if (resp && typeof resp.status !== 'undefined') err.status = resp.status;
      throw err;
    }
    const out = resp.body?.choices?.[0]?.message?.content;
    if (!out || !out.trim()) throw new Error('openai: empty response');
    const u = resp.body?.usage || {};
    const inTokens  = Number(u.prompt_tokens)     || 0;
    const outTokens = Number(u.completion_tokens) || 0;
    return { translatedText: out.trim(), inTokens, outTokens };
  }

  async function translateWithFallback(requestedModel, payloadBase) {
    const baseChain = OPENAI_MODEL_ALIAS[requestedModel] || [requestedModel || DEFAULT_MODEL];

    // 解決済みキャッシュ: 1-shot 試行 → 404 なら元チェーンへ
    const cached = aliasResolutionCache.get(requestedModel);
    if (cached) {
      try {
        const r = await translateOnce(cached, payloadBase);
        return { ...r, actualModel: cached };
      } catch (e) {
        if (!is404OrModelNotFound(e)) throw e;
        aliasResolutionCache.delete(requestedModel);
      }
    }

    let lastError;
    for (const candidate of baseChain) {
      try {
        const r = await translateOnce(candidate, payloadBase);
        aliasResolutionCache.set(requestedModel, candidate);
        if (candidate !== requestedModel) {
          console.debug(
            `[TDX-Translator] OpenAI model "${requestedModel}" resolved to "${candidate}" (alias fallback)`
          );
        }
        return { ...r, actualModel: candidate };
      } catch (e) {
        if (!is404OrModelNotFound(e)) throw e;
        console.debug(
          `[TDX-Translator] OpenAI model "${candidate}" unavailable, trying next in chain...`
        );
        lastError = e;
      }
    }
    throw lastError || new Error('openai: all alias candidates failed');
  }

  async function translate({ text, sourceLang, targetLang, model }) {
    if (!text || !targetLang) {
      throw new Error('openai: missing text/targetLang');
    }

    const requestedModel = model || DEFAULT_MODEL;
    const payloadBase = {
      messages: buildMessages(text, sourceLang, targetLang),
      temperature: 0.2,
    };

    const { translatedText, inTokens, outTokens, actualModel } =
      await translateWithFallback(requestedModel, payloadBase);

    return {
      translated: translatedText,
      sourceLang: sourceLang || null,
      backend: BACKEND_NAME,
      actualModel,
      usage: { modelId: actualModel, inTokens, outTokens, success: true },
    };
  }

  NS.Backends.openai = { isAvailable, translate };
})();
