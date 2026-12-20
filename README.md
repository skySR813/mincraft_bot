# Minecraft Bot

Mineflayer ベースの Minecraft Java Edition Bot です。Linux PC 上で Bot 本体、操作 GUI、ログビューアーを動かし、拠点・ベッド・食料を維持しながら自律サバイバルを行うことを目指しています。

> このリポジトリはバックアップ用に整理した作業スナップショットです。トークン、認証情報、ログ、ワールドデータ、実行時状態は含めていません。

## 構成

```text
linux-agent/
  agent.js              Bot 本体（知覚、経路探索、スキル、緊急制御）
  gui.js                操作 GUI（既定 3009 番）
  logs.js               ログ専用ビューアー（既定 3010 番）
  agent_cmd.py          ローカル制御 API 用 Python ヘルパー
  survival_controller.py 旧・補助コントローラー
  start-agent.sh        Bot 起動
  start-gui.sh          GUI 起動
  start-logs.sh         ログビューアー起動
  show-log-url.sh       ローカル端末にログ URL を表示
  agent-target.sh       接続先切り替え補助
  agent.env.example     設定サンプル
tests/
  execution-self-test.js 緊急制御・再試行ロジックの単体／ログ再生相当テスト
```

Bot 視点は既定で一人称 3007 番、三人称 3008 番です。GUI は 3009 番、ログビューアーは 3010 番、Bot 制御 API は 3210 番を使います。

## セットアップ

前提:

- Node.js 18 以上
- Minecraft Java Edition 1.21.4 互換サーバー、または互換プロキシ
- オンラインサーバーへ接続する場合は、正規の Minecraft Java Edition アカウント

```bash
cd linux-agent
npm install
cp agent.env.example agent.env
chmod 600 agent.env
# agent.env の MC_HOST / MC_PORT / MC_USER / MC_AUTH / AGENT_TOKEN を編集
./start-agent.sh
```

別ターミナルで GUI とログビューアーを起動できます。

```bash
cd linux-agent
./start-gui.sh
./start-logs.sh
./show-log-url.sh
```

`gui.token` は GUI 初回起動時にローカル生成されます。`agent.env` と `gui.token` は絶対にコミットしないでください。

## 安全上の注意

- GUI、ログビューアー、Bot 制御 API、視点ビューアーをインターネットへポート転送しないでください。LAN または Tailscale などのプライベートネットワーク内だけで使ってください。
- オンラインサーバーでは、サーバー管理者の許可とサーバールールに従ってください。
- ViaProxy などを使う場合も、アカウント認証情報や `saves.json` をリポジトリへ入れないでください。
- Bot は掘削、ブロック設置、攻撃、チェスト操作を行う場合があります。まず自分のテストサーバーで確認してください。

## 実装済みの主な仕組み

- 仮想 LiDAR、3D ボクセルコストマップ、A* 経路探索
- スキル層: 帰宅、羊／食料狩猟、木材・石収集、道具作成、ベッド作成、チェスト預け入れ、睡眠、食事など
- 自動カリキュラムとスキル成績・失敗記録
- 優先度 1: 緊急制御
  - HP、空腹、夜、日没期限、拠点距離、危険度、停滞を監視
  - 危険時は非安全タスク／非同期スキルをキャンセルし、帰宅・退避・睡眠を開始
  - 一時停止タスクに有効期限を設定し、死亡・リスポーン・夜明け・再起動で古い目標を破棄
  - 帰還中の新規作業開始を禁止
- 優先度 2: タスク状態一元化
  - 実行 ID、スキル名、目標、開始条件、中断条件、期限、予測／実所要時間、終了理由、代替行動を管理
  - 目標・タスク・スキルの不整合を定期検証して修正
- 優先度 3: 失敗条件付き再試行
  - 材料不足、到達不能、敵接近、夜／日没、詰まり、タイムアウトを分類
  - 代替行動、探索半径・目標量の縮小、ブラックリスト／方向回避、朝まで再開禁止などを適用
  - クールダウンと失敗回数を永続化し、失敗ごとに延長

AI 介入レベルは現在 Level 3（1 時間ごとの確認＋失敗時介入）で固定しています。安定度が十分に上がるまでは昇格しません。

## テスト

構文確認:

```bash
cd linux-agent
npm run check
node --check gui.js
node --check logs.js
```

緊急制御・再試行の単体／ログ再生相当テスト:

```bash
node tests/execution-self-test.js
```

Bot 起動後は制御 API の `executionSelfTest`、`executionStatus`、`interventionStatus` でも状態を確認できます。

## 既知の制限

- 複雑な地形、崖、樹冠、水辺では詰まる場合があります。
- 未ロードチャンクの地形や動物は検知できません。
- ネザーゲート作成・入場は未完成です。
- 長時間の完全自律運用はまだ検証中です。
