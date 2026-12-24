# Minecraft Bot Discord bridge（土台）

DiscordからMinecraft Botへ安全な命令だけを送る、無課金で動く小さなブリッジです。
Linux PC上で動かし、既存のBot制御チャンネル（127.0.0.1:3210）へだけ接続します。
外部へポートを開ける必要はありません。

## できる命令（許可ユーザー・許可チャンネルのみ）

- `!mc status` — 座標・HP・空腹・時刻・主な持ち物
- `!mc dig start` — 現在のチャンク掘削を再開（保存済みの層から）
- `!mc dig stop` — 掘削を停止
- `!mc goto x y z` — 指定座標へ移動（範囲制限あり）
- `!mc chat <文章>` — ゲーム内チャットへ送信（長さ制限あり）
- `!mc help` — 使い方

サーバーコマンド、破壊、アイテム破棄、権限変更などは受け付けません。
全命令は `audit.log` に記録されます（トークンは記録しません）。

## 安全なトークン登録（チャットに貼らない）

Discord Botトークンは、このチャットにもDiscordにも貼らないでください。
Linux PCのターミナルで次を実行すると、入力が画面に表示されずに
`discord.env`（権限600）へ保存されます。

```bash
cd ~/mc-ros-prototype/discord-bot
./register-token.sh
```

許可ユーザーIDと許可チャンネルIDも同じスクリプトで登録します
（IDは秘密ではないので表示されても問題ありません）。

## ユーザー作業（Discord側）

1. Discord Developer Portal（https://discord.com/developers/applications）で
   New Application を作成する
2. 左メニュー Bot → Add Bot → Reset Token でトークンを発行する
   （この画面でコピーしたトークンはチャットに貼らず、
   Linux PCの `register-token.sh` にだけ貼る）
3. Botページで **Message Content Intent** を有効にする
4. OAuth2 → URL Generator で scope `bot`、権限は
   View Channel / Send Messages / Read Message History だけを選び、
   生成されたURLから自分のサーバーへ招待する
5. Discordの設定 → 詳細設定 → 開発者モードを有効にし、
   自分のユーザーIDと、命令用チャンネルのIDをコピーして
   `register-token.sh` に登録する

## 起動

```bash
cd ~/mc-ros-prototype/discord-bot
npm install   # 初回のみ（discord.js、無料）
./start-discord-bot.sh
```

トークン未登録の間は起動せず、登録方法を表示して終了します。
