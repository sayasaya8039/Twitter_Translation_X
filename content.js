// Twitter Translation X — content script entry point.
// translator/*.js は IIFE で window.TDXTranslator.* に登録済み。
// x.com / twitter.com のトップフレームでのみ起動する。

(function () {
  'use strict';

  // 翻訳は top frame のみで有効化（iframe で多重起動させない）。
  try {
    if (window !== window.top) return;
  } catch (_) {
    return;
  }

  // -------------------------------------------------------
  // Ad / upsell hiding (TweetdeckX 由来 applyHideAds を移植)
  // -------------------------------------------------------
  const HIDE_ADS_STYLE_ID = 'ttx-hide-ads';
  const HIDE_UPSELL_STYLE_ID = 'ttx-hide-upsell';

  const HIDE_ADS_CSS = `
/* Hide promoted tweets (excludes cells containing video via placementTracking) */
[data-testid="cellInnerDiv"]:has([data-testid="placementTracking"] > [data-testid="top-impression-pixel"]) {
  display: none !important;
}

/* Hide promoted trends / "What's happening" ad slots */
[data-testid="trend"]:has([data-testid="placementTracking"]) {
  display: none !important;
}
`;

  const HIDE_UPSELL_CSS = `
/* Hide premium upsell banners and monetization nudges */
[data-testid="cellInnerDiv"]:has(a[href="/i/premium_sign_up"]),
[data-testid="cellInnerDiv"]:has(a[href="/i/verified-orgs-signup"]),
[data-testid="cellInnerDiv"]:has(a[href="/settings/monetization"]) {
  display: none !important;
}

/* Verified orgs / premium sidebar prompts */
aside[aria-label]:has(a[href="/i/premium_sign_up"]),
aside[aria-label]:has(a[href="/i/verified-orgs-signup"]) {
  display: none !important;
}
`;

  function applyStyle(id, css, enabled) {
    const existing = document.getElementById(id);
    if (enabled) {
      if (existing) return;
      const style = document.createElement('style');
      style.id = id;
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
    } else if (existing) {
      existing.remove();
    }
  }

  function applyCosmeticConfig(config) {
    applyStyle(HIDE_ADS_STYLE_ID, HIDE_ADS_CSS, !!(config && config.hideAds));
    applyStyle(HIDE_UPSELL_STYLE_ID, HIDE_UPSELL_CSS, !!(config && config.hidePremiumUpsell));
  }

  function fetchConfig() {
    return new Promise((resolve) => {
      let settled = false;
      const done = (cfg) => { if (!settled) { settled = true; resolve(cfg || {}); } };
      try {
        chrome.runtime.sendMessage({ type: 'tdx-translator-get-config' }, (resp) => {
          if (chrome.runtime.lastError) { done(null); return; }
          done(resp || null);
        });
      } catch (_) { done(null); }
      setTimeout(() => done(null), 1500);
    });
  }

  fetchConfig().then(applyCosmeticConfig);

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'tdx-translator-config-updated') {
        applyCosmeticConfig(msg.config || {});
      }
    });
  } catch (_) {}

  // -------------------------------------------------------
  // Translator bootstrap
  // -------------------------------------------------------
  if (window.TDXTranslator && typeof window.TDXTranslator.start === 'function') {
    try {
      window.TDXTranslator.start();
    } catch (e) {
      console.warn('[TTX] translator start failed:', e && e.message);
    }
  }
})();
