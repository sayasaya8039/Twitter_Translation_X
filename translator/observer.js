// TweetDeckX Fallback Translator - Observer
// MutationObserver でツイート DOM を監視し、IntersectionObserver で
// viewport 内に入ったツイートのみを翻訳トリガーに回す。
// React の仮想リストで DOM が破棄/再生成されるため、再登場時は
// cache 側で翻訳結果を保持する前提（observer 自身は ID 抽出のみ）。
//
// IIFE + window.TDXTranslator.Observer namespace 方式。
//
// v0.4 perf:
//   - MutationObserver callback を rAF + WeakSet 重複排除でバッチ化
//   - characterData 監視を除去（旧実装では target=Text node で closest が機能せず no-op 相当）
//   - scanExisting を rAF 分割（50 articles/frame）
//   - IntersectionObserver rootMargin を 50px に縮小（viewport 外の無駄な observe 削減）

(function () {
  'use strict';

  const TWEET_SELECTOR = 'article[data-testid="tweet"]';
  const TWEET_TEXT_SELECTOR = '[data-testid="tweetText"]';
  const SCAN_BATCH_SIZE = 50;
  const INTERSECTION_ROOT_MARGIN = '50px';
  const INTERSECTION_THRESHOLD = 0.01;

  let mutationObserver = null;
  let intersectionObserver = null;
  let onTweetSeenCallback = null;
  let onTweetRemovedCallback = null;
  let bodyRetryTimer = null;

  // article 要素 → { id, text, triggered }
  const trackedArticles = new WeakMap();
  // tweet id → article 要素（弱参照ではないが React が削除時に
  // removedNodes 経由で unregister するので過剰保持は発生しない想定）
  const idToArticle = new Map();

  // rAF batcher for MutationObserver records
  let pendingRecords = [];
  let rafScheduled = false;

  function extractTweetId(article) {
    if (!article || !article.querySelectorAll) return null;
    const links = article.querySelectorAll('a[href*="/status/"]');
    for (const a of links) {
      const href = a.getAttribute('href');
      if (!href) continue;
      const m = href.match(/\/status\/(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  function extractTweetText(article) {
    if (!article || !article.querySelector) return '';
    const node = article.querySelector(TWEET_TEXT_SELECTOR);
    if (!node) return '';
    // innerText は viewport 外だと空になる場合があるので textContent を優先
    const txt = node.textContent || node.innerText || '';
    return txt.trim();
  }

  function registerArticle(article) {
    if (!article || trackedArticles.has(article)) return;
    const id = extractTweetId(article);
    if (!id) return; // permalink がまだ差し込まれていない場合はスキップ
    const text = extractTweetText(article);
    if (!text) return; // 本文がまだ描画されていない場合はスキップ

    trackedArticles.set(article, { id, text, triggered: false });
    idToArticle.set(id, article);
    if (intersectionObserver) {
      try { intersectionObserver.observe(article); } catch (e) { /* detached */ }
    }
  }

  function unregisterArticle(article) {
    if (!article) return;
    const info = trackedArticles.get(article);
    if (!info) return;
    trackedArticles.delete(article);
    // idToArticle から自分が登録されていれば外す
    const current = idToArticle.get(info.id);
    if (current === article) idToArticle.delete(info.id);
    if (intersectionObserver) {
      try { intersectionObserver.unobserve(article); } catch (e) { /* detached */ }
    }
    if (typeof onTweetRemovedCallback === 'function') {
      try { onTweetRemovedCallback({ id: info.id, article }); } catch (e) { /* swallow */ }
    }
  }

  function handleIntersect(entries) {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const article = entry.target;
      const info = trackedArticles.get(article);
      if (!info) {
        try { intersectionObserver.unobserve(article); } catch (e) {}
        continue;
      }
      if (info.triggered) continue;
      // 本文が後から描画されているケースに備えて再取得
      if (!info.text || info.text.length < 1) {
        const latest = extractTweetText(article);
        if (latest) info.text = latest;
        else continue;
      }
      info.triggered = true;
      const seenAt = performance.now();
      const NS = window.TDXTranslator;
      const M = NS && NS.Metrics;
      if (M && M.mark) M.mark('tdx-tweet-seen');
      if (typeof onTweetSeenCallback === 'function') {
        try {
          onTweetSeenCallback({ id: info.id, text: info.text, article, seenAt });
        } catch (e) { /* swallow; 1 ツイート失敗で全体を落とさない */ }
      }
      // 1 ツイートにつき 1 回だけ発火
      try { intersectionObserver.unobserve(article); } catch (e) {}
    }
  }

  function walkForTweets(node, handler) {
    if (!node || node.nodeType !== 1) return;
    if (typeof node.matches === 'function' && node.matches(TWEET_SELECTOR)) {
      handler(node);
    }
    if (typeof node.querySelectorAll === 'function') {
      const found = node.querySelectorAll(TWEET_SELECTOR);
      for (const a of found) handler(a);
    }
  }

  function handleMutationsRaw(records) {
    if (records && records.length) {
      // push.apply で一気に取り込み（...records の spread spread は大量時に stack overflow の懸念）
      for (let i = 0; i < records.length; i++) pendingRecords.push(records[i]);
    }
    if (!rafScheduled) {
      rafScheduled = true;
      requestAnimationFrame(flushMutations);
    }
  }

  function flushMutations() {
    rafScheduled = false;
    if (pendingRecords.length === 0) return;
    const records = pendingRecords;
    pendingRecords = [];

    // 同一 article に対する重複 closest() を抑制
    const seenLateArticles = new WeakSet();

    for (const rec of records) {
      if (rec.addedNodes && rec.addedNodes.length) {
        for (const n of rec.addedNodes) walkForTweets(n, registerArticle);
      }
      if (rec.removedNodes && rec.removedNodes.length) {
        for (const n of rec.removedNodes) walkForTweets(n, unregisterArticle);
      }
      // article が残ったまま内部の text/permalink が遅延で入るケースに対応
      if (rec.type === 'childList') {
        const target = rec.target;
        if (target && target.nodeType === 1 && typeof target.closest === 'function') {
          const article = target.closest(TWEET_SELECTOR);
          if (article && !seenLateArticles.has(article)) {
            seenLateArticles.add(article);
            if (!trackedArticles.has(article)) registerArticle(article);
          }
        }
      }
    }
  }

  function scanExisting() {
    if (!document.body) return;
    const articles = Array.from(document.body.querySelectorAll(TWEET_SELECTOR));
    if (articles.length === 0) return;
    let cursor = 0;
    const processBatch = () => {
      const end = Math.min(cursor + SCAN_BATCH_SIZE, articles.length);
      for (; cursor < end; cursor++) {
        registerArticle(articles[cursor]);
      }
      if (cursor < articles.length) {
        requestAnimationFrame(processBatch);
      }
    };
    processBatch();
  }

  function startObserver(opts) {
    opts = opts || {};
    onTweetSeenCallback = opts.onTweetSeen || null;
    onTweetRemovedCallback = opts.onTweetRemoved || null;
    if (mutationObserver || intersectionObserver) stopObserver();

    intersectionObserver = new IntersectionObserver(handleIntersect, {
      root: null,
      rootMargin: INTERSECTION_ROOT_MARGIN,
      threshold: INTERSECTION_THRESHOLD,
    });

    mutationObserver = new MutationObserver(handleMutationsRaw);

    const bootstrap = () => {
      if (!document.body) {
        bodyRetryTimer = setTimeout(bootstrap, 100);
        return;
      }
      try {
        // characterData は旧実装で target=Text node のため無効だった — 除去で event 量削減
        mutationObserver.observe(document.body, {
          childList: true,
          subtree: true,
        });
      } catch (e) { /* body detached — noop */ }
      scanExisting();
    };
    bootstrap();
  }

  function stopObserver() {
    if (bodyRetryTimer) {
      clearTimeout(bodyRetryTimer);
      bodyRetryTimer = null;
    }
    if (mutationObserver) {
      try { mutationObserver.disconnect(); } catch (e) {}
      mutationObserver = null;
    }
    if (intersectionObserver) {
      try { intersectionObserver.disconnect(); } catch (e) {}
      intersectionObserver = null;
    }
    pendingRecords = [];
    rafScheduled = false;
    idToArticle.clear();
    onTweetSeenCallback = null;
    onTweetRemovedCallback = null;
  }

  function getArticleById(id) {
    return idToArticle.get(id) || null;
  }

  const NS = window.TDXTranslator = window.TDXTranslator || {};
  NS.Observer = {
    startObserver,
    stopObserver,
    getArticleById,
  };
})();
