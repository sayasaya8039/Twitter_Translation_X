// TDXTranslator.Backends.gemini — Gemini REST via background.js proxy.
// Unified contract: isAvailable() queries background for key status.
// translate returns { translated, sourceLang, backend, usage }, throws on error.
//
// Option B alias fallback: 仕様書 ID (gemini-3.1-flash / gemini-3.1-pro-preview) が
// 実在しない / Google API 側で未公開の場合、実在する近縁モデルへ透過フォールバック。
// 解決結果は aliasResolutionCache にメモ化して 2 回目以降は 1 ショットで成功させる。

(function () {
  'use strict';

  window.TDXTranslator = window.TDXTranslator || {};
  const NS = window.TDXTranslator;
  NS.Backends = NS.Backends || {};

  const DEFAULT_MODEL = 'gemini-2.5-flash';
  const BACKEND_NAME = 'gemini';

  // 仕様書 ID → 試行順チェーン。先頭が仕様書通りの ID、失敗したら次候補へ。
  const GEMINI_MODEL_ALIAS = {
    'gemini-3.1-flash':       ['gemini-3.1-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash'],
    'gemini-3.1-pro-preview': ['gemini-3.1-pro-preview', 'gemini-3-pro-preview', 'gemini-2.5-pro'],
  };

  // model ID → 実在確認済みの actualModel を記憶（セッション内、メモリのみ）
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

  function buildPrompt(text, sourceLang, targetLang) {
    const src = sourceLang && sourceLang !== 'und' ? sourceLang : 'the source language';
    return `Translate the following text from ${src} to ${targetLang}. Output only the translation. No commentary, no quotes, no explanation.\n\n${text}`;
  }

  // Gemini API の「モデル不在 / 未サポート」エラーを判定。
  // status 404 / 400 かつメッセージに model-not-found 系文言が含まれる場合に true。
  function is404OrModelNotFound(err) {
    if (!err) return false;
    const msg = typeof err.message === 'string' ? err.message : String(err);
    const lower = msg.toLowerCase();
    // background proxy 側は status を err.status / err.httpStatus で返す実装が一般的。
    // ただし現状 proxy は { ok:false, error } のテキストで返すため文字列判定が主軸。
    const status = err.status || err.httpStatus || err.code;
    const statusMatch = status === 404 || status === 400 ||
      /\b(404|400)\b/.test(lower);
    const phraseMatch =
      lower.includes('not_found') ||
      lower.includes('not found') ||
      lower.includes('is not supported') ||
      lower.includes('is not found') ||
      lower.includes('model not found') ||
      lower.includes('unsupported model') ||
      lower.includes('invalid model') ||
      lower.includes('does not exist') ||
      lower.includes('unknown model');
    return statusMatch || phraseMatch;
  }

  async function translateOnce(candidateModel, payload) {
    const resp = await sendMessage({
      type: 'tdx-translator-proxy',
      provider: BACKEND_NAME,
      model: candidateModel,
      payload,
    });

    if (!resp || !resp.ok) {
      const err = new Error((resp && resp.error) || 'gemini proxy failed');
      if (resp && typeof resp.status !== 'undefined') err.status = resp.status;
      throw err;
    }
    const out = resp.body?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!out || !out.trim()) throw new Error('gemini: empty response');
    const meta = resp.body?.usageMetadata || {};
    const inTokens  = Number(meta.promptTokenCount)     || 0;
    const outTokens = Number(meta.candidatesTokenCount) || 0;
    return { translatedText: out.trim(), inTokens, outTokens };
  }

  async function translateWithFallback(requestedModel, payload) {
    const baseChain = GEMINI_MODEL_ALIAS[requestedModel] || [requestedModel || DEFAULT_MODEL];

    // キャッシュ命中: 過去に解決済みなら 1 ショット試行 → 失敗時は元チェーンへ戻る
    const cached = aliasResolutionCache.get(requestedModel);
    if (cached) {
      try {
        const r = await translateOnce(cached, payload);
        return { ...r, actualModel: cached };
      } catch (e) {
        if (!is404OrModelNotFound(e)) throw e;
        aliasResolutionCache.delete(requestedModel);
        // fall through to full chain
      }
    }

    let lastError;
    for (const candidate of baseChain) {
      try {
        const r = await translateOnce(candidate, payload);
        aliasResolutionCache.set(requestedModel, candidate);
        if (candidate !== requestedModel) {
          console.debug(
            `[TDX-Translator] Gemini model "${requestedModel}" resolved to "${candidate}" (alias fallback)`
          );
        }
        return { ...r, actualModel: candidate };
      } catch (e) {
        if (!is404OrModelNotFound(e)) throw e;
        console.debug(
          `[TDX-Translator] Gemini model "${candidate}" unavailable, trying next in chain...`
        );
        lastError = e;
      }
    }
    throw lastError || new Error('gemini: all alias candidates failed');
  }

  async function translate({ text, sourceLang, targetLang, model }) {
    if (!text || !targetLang) {
      throw new Error('gemini: missing text/targetLang');
    }

    const payload = {
      contents: [{ parts: [{ text: buildPrompt(text, sourceLang, targetLang) }] }],
      generationConfig: { temperature: 0.2, topP: 0.95 },
      safetySettings: [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
        { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
      ],
    };

    const requestedModel = model || DEFAULT_MODEL;
    const { translatedText, inTokens, outTokens, actualModel } =
      await translateWithFallback(requestedModel, payload);

    return {
      translated: translatedText,
      sourceLang: sourceLang || null,
      backend: BACKEND_NAME,
      actualModel,
      // PRICING lookup は actualModel で行う（実使用モデルの料金を正確に計上）
      usage: { modelId: actualModel, inTokens, outTokens, success: true },
    };
  }

  NS.Backends.gemini = { isAvailable, translate };
})();
