# Changelog

## v1.1.0 (2026-04-21)

- **広告非表示機能** を移植 (TweetdeckX `applyHideAds` 由来)
  - プロモツイート: `placementTracking` + `top-impression-pixel` 付きの `cellInnerDiv` を CSS で非表示
  - 広告トレンド: `[data-testid="trend"]` 内の placementTracking
  - Premium / 認証済み組織 勧誘バナー: `/i/premium_sign_up`, `/i/verified-orgs-signup`, `/settings/monetization`
- 設定ページに独立したトグル 2 個を追加
  - 「プロモツイート（広告）を非表示にする」
  - 「Premium / 認証済み組織の勧誘バナーを非表示にする」
- 設定変更は `tdx-translator-config-updated` ブロードキャストで即時反映（タブリロード不要）

## v1.0.1 (2026-04-21)

- `icons/icon{16,48,128}.png` を専用アイコン (twitter-translation-x-icon) に差し替え
- 512px 原本を `icons/icon512.png` として同梱

## v1.0.0 (2026-04-21)

初回リリース。[TweetdeckX](https://github.com/ngalatis/TweetdeckX) v0.8.1 の翻訳サブシステムを切り出した Chrome 拡張。

### 取り込み

- `translator/*` (index / cache / detector / router / ui / observer / usage / metrics)
- `translator/backends/*` (chrome / gemini / openai / claude)
- `translator/wasm/*` (Zig 製 probe.wasm 含む)
- `background.js` から translator proxy / config / usage / diag ハンドラ

### 変更

- `manifest.json` を単機能拡張向けに書き直し (permissions: `storage` のみ)
- `content.js` を最小化 (top frame のみで `TDXTranslator.start()` を呼ぶ)
- 新規 `options.html/css/js` を追加し、TweetdeckX の deck 画面なしで設定可能に
- iframe cookie bridge / declarativeNetRequest / webRequest / deck/* を全削除

### 削除

- マルチカラムデッキ (deck.html / deck/ / deck.css)
- `page-context.js`, `rules.json`, `stub.json`
- `_locales/` (現状は UI 文字列を HTML に直書き)
