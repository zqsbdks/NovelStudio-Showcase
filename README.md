<div align="center">

# 墨境工房 OS · Novel Studio

**WebGL2 リキッドガラス × マルチモーダル AI 創作スタジオ（小説・画像・音声同期動画・インタラクティブ RPG）**

![Showcase Hero](docs/showcase_ja_hero.png)

**日本語 (Default UI)** · **English** · **中文** — ワンクリックリアルタイム言語切替

![Node.js](https://img.shields.io/badge/Node.js-24+-339933?logo=node.js&logoColor=white)
![WebGL2](https://img.shields.io/badge/WebGL2-GLSL_300es-6366f1)
![ComfyUI](https://img.shields.io/badge/GPU_Orchestration-96GB_VRAM_Dual_Residency-2dd4bf)
![License](https://img.shields.io/badge/Portfolio-Showcase_Edition-fbbf24)

</div>

---

## 🇯🇵 日本語概要（ポートフォリオ版）

**墨境工房 OS（Novel Studio）** は、長編小説の執筆・複数画像参照によるキャラクター一貫性画像生成・音声同期動画生成・インタラクティブ RPG 劇場・メディア資産管理を **ひとつの Spatial OS 空間ガラス UI** に統合したフルスタック AI 創作ワークベンチです。

> 本リポジトリは **面接・ポートフォリオ公開用のクリーンエディション** です。プライベートデータ（`data/`）・ローカルモデル・認証情報をすべて除外し、**日本語デフォルト UI（`日本語 ↔ 中文` 即時切替対応）** を実装しています。

### ✨ 主な特徴・技術的見どころ

1. **Spatial OS × WebGL2 リキッドガラス UI（ゼロ依存・ネイティブ実装）**
   - `modules/ambient-fx.js`：GLSL 300es フラグメントシェーダーによるドメインワープ FBM 流体オーロラ、色収差（RGB シフト）、ポインター追従光学レンズ効果、クリック衝撃波リップル、3D パララックス粒子星雲を外部ライブラリなしで実装。
   - **3 種類のリアルタイムシェーダー配色**（オーロラ / サイバー / エメラルド）、**ライト・パール / ダーク・オーロラ** 両テーマ、軽量モード切替、リサイズ時のシームレス再描画に対応。
   - VisionOS 風のフローティング左ナビゲーションレール、中央配置の **Dynamic Island 制御バー**、3D チルト対応 **Bento ダッシュボード**、`Ctrl + K` Spotlight コマンドパレットを実装。
2. **リアルタイム日英中・バイリンガル i18n エンジン (`modules/i18n.js`)**
   - `TreeWalker` + `MutationObserver` + `WeakMap` ベースで静的 HTML と動的生成 DOM の両方をシームレスに **日本語 ↔ 中文** 即時切替（ユーザー執筆本文は誤翻訳防止のため自動保護）。
3. **96GB GPU デュアル常駐オーケストレーション**
   - `colab/remote_boot.py` & `colab/remote_media_boot.py`：RTX PRO 6000 (96GB VRAM) 上で **LLM（llama.cpp / Qwen・Muse 系）と画像生成エンジン（ComfyUI / MOSS-Image BF16）を同時常駐** させ、執筆しながらバックグラウンドで挿絵・動画を生成。
   - 動画生成では **MiniMax-H3（BF16・8ステップ）** と **LTX-2.5** のデュアルエンジンに対応し、環境音・フォーリーの同時生成と「画像 → 動画」自動連携を実現。
4. **長文コンテキスト管理・一貫性ガード・デモ保護モード**
   - 複数章の原文コンテキスト注入・テンポ制御ガード（`modules/prompt-guard.js`）・グローバル統一アートスタイル（`modules/art-style-presets.js`）により、長編執筆からビジュアル化まで破綻なく接続。
   - **🛡️ デモ保護モード**：画面プレゼン時に作品名や画像を CSS レイヤーのみで瞬時にマスクし、ローカルデータを一切変更せずに安全にデモ可能。

### 🏗️ システム構成

```text
NovelStudio-Showcase/
├── app/
│   ├── server.js                  # Node.js バックエンド API・永続キュー・プロキシ
│   ├── server-upgrades.js         # マルチ参照キャラクター固定 & 高度連携ルート
│   ├── colab-manager.js           # クラウド GPU ライフサイクル & ステータス監視
│   ├── media-store.js             # ローカル画像・動画アセット索引
│   ├── colab/
│   │   ├── remote_boot.py         # LLM 推論サーバー（llama.cpp）自動起動
│   │   └── remote_media_boot.py   # ComfyUI 画像・動画エンジン & VRAM 制御
│   └── public/
│       ├── index.html             # Spatial OS シェル & Dynamic Island
│       ├── liquid-glass-theme.css # リキッドガラス・Bento・レスポンシブ設計
│       └── modules/
│           ├── ambient-fx.js      # WebGL2 GLSL 流体シェーダー & 3D 粒子
│           ├── spatial-studio.js  # Bento ハブ・96GB VRAM ゲージ・Ctrl+K パレット
│           ├── i18n.js            # 日本語 / 中文リアルタイム切替エンジン
│           ├── art-style-presets.js
│           ├── character-inspiration-studio.js
│           ├── character-profile-ui.js
│           ├── prompt-guard.js
│           └── rpg-game-ui.js
└── docs/
    └── showcase_ja_hero.png
```

### 🚀 ローカル起動方法

```bash
git clone https://github.com/zqsbdks/NovelStudio-Showcase.git
cd NovelStudio-Showcase/app
npm install
node server.js
```

ブラウザで `http://127.0.0.1:3880` を開くと起動します（外部 API や GPU サーバー未接続の状態でも、UI・シェーダー・コマンドパレット・ローカル編集機能をそのまま体験できます）。

---

## 🇬🇧 English Overview

**Novel Studio OS** is a full-stack multimodal AI creation workbench combining long-context fiction writing, multi-reference image generation (`MOSS-Image BF16 + SnapRef v4`), audio-synced video generation (`MiniMax-H3 / LTX-2.5`), an interactive RPG theater, and a local media asset library inside a zero-dependency **Spatial OS × WebGL2 Liquid Glass** interface.

- **Default UI Language**: Japanese (`日本語`), with instant runtime switching to Chinese (`中文`) via the rail toggle or `Ctrl + K`.
- **Clean Portfolio Edition**: All private user data, local model weights, API credentials, and non-SFW presets have been completely removed.
- **Tech Highlights**: Native WebGL2 GLSL 300es domain-warped FBM fluid shader, 3D parallax particle nebula, live SVG 96GB VRAM telemetry gauge, dual-residency LLM + ComfyUI GPU orchestration, unified global art-style presets, and pure-CSS Presentation Safe Mode.

---

## 🇨🇳 中文简介

**墨境工坊 OS（Novel Studio）** 是集长篇小说创作、多图参考角色锁脸生图、音画同步视频生成、互动 RPG 剧场与本地媒体资料库于一体的全栈多模态 AI 创作工作台。

- **面试公开精简版**：已移除所有私人数据目录、密钥与非展示配置，并内置 **日语默认界面（支持 `日本語 ↔ 中文` 一键实时切换）**。
- **核心亮点**：零依赖原生 WebGL2 流体折射着色器、3D 视差粒子、VisionOS 悬浮导航轨、居中灵动岛、3D 倾斜 Bento 总览、`Ctrl + K` 全局指令面板、96G 显存双模并发调度与纯前端演示脱敏模式。
