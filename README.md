# Twitter Translation X

X (旧 Twitter) のタイムラインを自動翻訳する Chrome 拡張機能。[TweetdeckX](https://github.com/ngalatis/TweetdeckX) の **フォールバック翻訳サブシステム** だけを切り出し、通常の x.com / twitter.com 画面上で動くようにしたもの。

現行バージョン: **v1.1.0**

## 特徴

- **Chrome 内蔵 Translator API** を既定で使用 (Chrome 141+ / オンデバイス / 無料)
- **有料 API フォールバック**: Gemini 2.5 / 3.1、OpenAI GPT-5.4 (nano/mini/full)、Claude (haiku/sonnet/opus)
- **IndexedDB キャッシュ** — 翻訳結果はセッション越しに保持
- **本文置換方式** — 元テキストは hover ツールチップで保持
- **API キーはブラウザ外に出ない** — `chrome.storage.local` 保管、background service worker のみがアクセス
- **軽量** — マルチカラム UI / cookie bridge / declarativeNetRequest を削除した最小構成
- **広告・勧誘非表示** (v1.1.0+) — プロモツイート / Premium 勧誘を CSS で隠す（トグル ON/OFF 可）

## インストール

1. このフォルダをダウンロード (or `git clone`)
2. Chrome で `chrome://extensions` を開く
3. 右上の「デベロッパーモード」を ON
4. 「パッケージ化されていない拡張機能を読み込む」→ このフォルダを選択
5. 拡張機能のアイコンをクリック → 設定ページが開く

## 使い方

1. 拡張アイコンをクリックして設定ページを開く
2. **自動翻訳を有効にする** を ON
3. **翻訳先言語** を選択
4. **優先モード** を選択:
   - `Chrome のみ` — 無料・オンデバイス
   - `ハイブリッド` — Chrome 優先、失敗時に有料 API
   - `有料 API 優先`
5. (任意) Gemini / OpenAI / Claude の API キーを入力 → 「保存」

設定変更後は x.com のタブを再読み込みしなくても反映されます。

## 構成

```
Twitter_Translation_X/
├── manifest.json          # MV3 マニフェスト
├── background.js          # Service worker: config/key 管理 + 翻訳 API プロキシ
├── content.js             # Content script: top frame で TDXTranslator.start() を呼ぶ
├── content.css            # 翻訳 UI 用の最小スタイル
├── options.html/.css/.js  # 設定ページ
├── icons/                 # アイコン (16 / 48 / 128)
└── translator/            # 翻訳サブシステム (TweetdeckX 由来)
    ├── index.js           # エントリ / observer オーケストレーション
    ├── cache.js           # IndexedDB キャッシュ
    ├── detector.js        # Chrome LanguageDetector + WASM フォールバック
    ├── router.js          # バックエンドルーティング / Semaphore / hedging
    ├── observer.js        # rAF バッチ MutationObserver + IntersectionObserver
    ├── ui.js              # 本文置換 + hover ツールチップ
    ├── usage.js           # 使用量トラッキング
    ├── metrics.js         # 診断メトリクス
    ├── backends/
    │   ├── chrome.js      # Chrome 内蔵 Translator
    │   ├── gemini.js      # Google Gemini
    │   ├── openai.js      # OpenAI
    │   └── claude.js      # Anthropic Claude
    └── wasm/
        ├── index.js       # main-thread wrapper
        ├── worker.js      # on-demand compute worker
        └── probe.wasm     # Zig 製 言語判定 / ハッシュ
```

## 権限

| 権限 | 用途 |
|---|---|
| `storage` | 設定 / API キー / キャッシュメタ / 使用量の保存 |
| ホスト `x.com`, `twitter.com` | タイムライン DOM の監視・書き換え |
| ホスト `generativelanguage.googleapis.com` | Gemini 呼び出し (キー設定時のみ) |
| ホスト `api.openai.com` | OpenAI 呼び出し (キー設定時のみ) |
| ホスト `api.anthropic.com` | Claude 呼び出し (キー設定時のみ) |

**行わないこと:** データ収集、アナリティクス、トラッキングは一切行いません。翻訳リクエストは拡張の service worker から該当プロバイダに直接送信されます。

## 既知の制限

- Chrome 内蔵 Translator は Chrome 141+ が必要。モデル DL は言語ペアあたり 10-30 秒
- X の SPA ナビゲーション直後に翻訳ボタンの状態がずれる場合あり。ページリロードで復旧
- 画像内テキスト / 動画字幕 / DM は対象外

## ライセンス

ISC License — 抽出元の [TweetdeckX](https://github.com/ngalatis/TweetdeckX) に準拠。
