# 墨境工房 OS · Novel Studio (`app/`)

フルスタック・マルチモーダル AI 創作ワークベンチの本体ソースコードです。  
詳細はリポジトリ直下の [README.md](../README.md) をご覧ください。

## ローカル起動 (Quick Start)

```bash
cd app
npm install   # 初回のみ（依存関係が少ないため高速）
node server.js
```

起動後、ブラウザで `http://127.0.0.1:3880` を開いてください。  
デフォルト表示言語は **日本語**（左サイドバーの `🌐` ボタンまたは `Ctrl + K` で日本語 / 中文を即時切替可能）です。

- **バックエンド**: `server.js`, `server-upgrades.js`, `colab-manager.js`, `media-store.js`
- **フロントエンド**: `public/index.html`, `public/liquid-glass-theme.css`, `public/modules/`
  - `ambient-fx.js` — WebGL2 GLSL 流体リキッドガラス & 3D パララックス粒子
  - `spatial-studio.js` — Bento ハブ・96GB VRAM ゲージ・`Ctrl+K` コマンドパレット・デモ保護モード
  - `i18n.js` — 日本語 / 中文リアルタイム多言語エンジン
  - `art-style-presets.js` — 全画面統一アートスタイル管理
  - `character-inspiration-studio.js` — オリジナルキャラクターデザイン生成
- **クラウド推論連携**: `colab/remote_boot.py`, `colab/remote_media_boot.py`（MOSS-Image BF16 / MiniMax-H3 / LTX-2.5 / llama.cpp）
