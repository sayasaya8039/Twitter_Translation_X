// TweetDeckX Translator - UI layer
// Replaces tweet text in-place, stashes the original into dataset,
// shows a macOS-style hover tooltip with the original, and a tiny
// backend badge in the lower-right corner of translated elements.
//
// Exposed as: window.TDXTranslator.UI = { applyTranslation, revert, isTranslated, getOriginal, BACKENDS }
// (Content scripts cannot consume ESM; IIFE + window namespace is the delivery pattern.)

(function (global) {
  'use strict';

  const DATA_ORIGINAL = 'tdxOriginalText';   // attr: data-tdx-original-text
  const DATA_TRANSLATED = 'tdxTranslated';   // attr: data-tdx-translated
  const BADGE_CLASS = 'tdx-trans-badge';
  const REPLACED_CLASS = 'tdx-trans-replaced';
  const STYLE_ID = 'tdx-trans-styles';

  const BACKEND_LABELS = {
    chrome: { icon: '🧭', name: 'Chrome' },
    gemini: { icon: '✨', name: 'Gemini' },
    openai: { icon: '🤖', name: 'OpenAI' },
    claude: { icon: '🎯', name: 'Claude' },
  };

  const TOOLTIP_CSS = `
.tdx-trans-tooltip {
  position: fixed;
  z-index: 2147483647;
  max-width: min(420px, 80vw);
  pointer-events: none;
  opacity: 0;
  transform: translateY(-4px);
  transition: opacity .12s ease-out, transform .12s ease-out;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
}
.tdx-trans-tooltip__shell {
  padding: 8px 10px;
  border-radius: 10px;
  background: rgba(28, 28, 30, 0.94);
  color: #f2f2f7;
  font-size: 12px;
  line-height: 1.45;
  backdrop-filter: saturate(180%) blur(22px);
  -webkit-backdrop-filter: saturate(180%) blur(22px);
  box-shadow: 0 10px 30px rgba(0,0,0,.35), inset 0 0 0 .5px rgba(255,255,255,.08);
}
.tdx-trans-tooltip__label {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: .08em;
  opacity: .7;
  text-transform: uppercase;
  padding-bottom: 2px;
}
.tdx-trans-tooltip__body {
  white-space: pre-wrap;
  word-break: break-word;
}
.tdx-trans-badge {
  position: absolute;
  right: 4px;
  bottom: 4px;
  padding: 1px 5px;
  border-radius: 6px;
  background: rgba(0,0,0,.55);
  color: rgba(255,255,255,.92);
  font-size: 9px;
  font-weight: 500;
  letter-spacing: .02em;
  line-height: 1.3;
  pointer-events: none;
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
}
.tdx-trans-replaced { cursor: help; }
@media (prefers-color-scheme: light) {
  .tdx-trans-tooltip__shell {
    background: rgba(250, 250, 252, 0.94);
    color: #0f1419;
    box-shadow: 0 10px 30px rgba(0,0,0,.15), inset 0 0 0 .5px rgba(0,0,0,.08);
  }
  .tdx-trans-badge { background: rgba(28,28,30,.55); }
}
`;

  let tooltipEl = null;
  let hideTimer = null;
  let activeTarget = null;

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = TOOLTIP_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function ensureTooltip() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    ensureStyles();
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'tdx-trans-tooltip';
    tooltipEl.setAttribute('role', 'tooltip');
    const shell = document.createElement('div');
    shell.className = 'tdx-trans-tooltip__shell';
    const label = document.createElement('div');
    label.className = 'tdx-trans-tooltip__label';
    label.textContent = '原文';
    const body = document.createElement('div');
    body.className = 'tdx-trans-tooltip__body';
    shell.appendChild(label);
    shell.appendChild(body);
    tooltipEl.appendChild(shell);
    document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function positionTooltip(target) {
    const el = tooltipEl;
    if (!el) return;
    const rect = target.getBoundingClientRect();
    el.style.left = '0px';
    el.style.top = '0px';
    const t = el.getBoundingClientRect();
    let x = rect.left + rect.width / 2 - t.width / 2;
    let y = rect.top - t.height - 8;
    if (y < 8) y = rect.bottom + 8;
    x = Math.max(8, Math.min(window.innerWidth - t.width - 8, x));
    el.style.left = x + 'px';
    el.style.top = y + 'px';
  }

  function showTooltip(target) {
    const original = target.dataset[DATA_ORIGINAL];
    if (!original) return;
    const el = ensureTooltip();
    const body = el.querySelector('.tdx-trans-tooltip__body');
    if (body) body.textContent = original;
    positionTooltip(target);
    el.style.opacity = '1';
    el.style.transform = 'translateY(0)';
    activeTarget = target;
    clearTimeout(hideTimer);
  }

  function hideTooltip() {
    if (!tooltipEl) return;
    tooltipEl.style.opacity = '0';
    tooltipEl.style.transform = 'translateY(-4px)';
    activeTarget = null;
  }

  function attachHover(element) {
    if (element.__tdxTransHoverBound) return;
    element.__tdxTransHoverBound = true;
    element.addEventListener('mouseenter', () => showTooltip(element));
    element.addEventListener('mouseleave', () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hideTooltip, 80);
    });
    element.addEventListener('focus', () => showTooltip(element));
    element.addEventListener('blur', hideTooltip);
  }

  function backendLabel(backend) {
    return BACKEND_LABELS[backend] || { icon: '🤖', name: backend || 'AI' };
  }

  function ensureBadge(container, backend) {
    let badge = null;
    for (const child of container.children) {
      if (child.classList && child.classList.contains(BADGE_CLASS)) { badge = child; break; }
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = BADGE_CLASS;
      container.appendChild(badge);
    }
    const { icon, name } = backendLabel(backend);
    badge.textContent = `${icon} ${name}`;
    badge.dataset.tdxBackend = backend || '';
  }

  function applyTranslation(element, opts) {
    const o = opts || {};
    const translatedText = o.translatedText;
    const originalText = o.originalText;
    const backend = o.backend;
    if (!element || typeof translatedText !== 'string') return;
    ensureStyles();
    // Preserve the original — keep the first-seen value across re-applies (React re-renders).
    if (!element.dataset[DATA_ORIGINAL]) {
      element.dataset[DATA_ORIGINAL] = typeof originalText === 'string'
        ? originalText
        : (element.textContent || '');
    }
    element.textContent = translatedText;
    element.dataset[DATA_TRANSLATED] = backend || 'unknown';
    element.setAttribute('title', element.dataset[DATA_ORIGINAL]);
    element.classList.add(REPLACED_CLASS);
    const cs = getComputedStyle(element);
    if (cs.position === 'static') element.style.position = 'relative';
    ensureBadge(element, backend);
    attachHover(element);
  }

  function revert(element) {
    if (!element) return;
    const original = element.dataset ? element.dataset[DATA_ORIGINAL] : null;
    if (typeof original === 'string') element.textContent = original;
    if (element.dataset) {
      delete element.dataset[DATA_ORIGINAL];
      delete element.dataset[DATA_TRANSLATED];
    }
    element.removeAttribute('title');
    element.classList.remove(REPLACED_CLASS);
    element.style.removeProperty('cursor');
    const toRemove = [];
    for (const child of element.children) {
      if (child.classList && child.classList.contains(BADGE_CLASS)) toRemove.push(child);
    }
    toRemove.forEach(n => n.remove());
    if (activeTarget === element) hideTooltip();
  }

  function isTranslated(element) {
    // Source of truth per contract: original stash presence.
    if (!element || !element.dataset) return false;
    return Object.prototype.hasOwnProperty.call(element.dataset, DATA_ORIGINAL)
      || typeof element.dataset[DATA_ORIGINAL] === 'string';
  }

  function getOriginal(element) {
    return element && element.dataset ? (element.dataset[DATA_ORIGINAL] || null) : null;
  }

  const ns = global.TDXTranslator || (global.TDXTranslator = {});
  ns.UI = {
    applyTranslation,
    revert,
    isTranslated,
    getOriginal,
    BACKENDS: BACKEND_LABELS,
  };
})(typeof window !== 'undefined' ? window : globalThis);
