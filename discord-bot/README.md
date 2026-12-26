# Minecraft Bot Discord bridge

DiscordからMinecraft Botを**起動・退出・操作**できる、無課金で動くブリッジです。
Linux PC上で動かし、既存のBot制御チャンネル（127.0.0.1:3210）へだけ接続します。
外部へポートを開ける必要はありません。Bot本体（agent.js）は変更しません。

## できること（許可ユーザー・許可チャンネルのみ）

ボタンでも `!mc` コマンドでも操作できます。

| 操作 | ボタン | コマンド |
|---|---|---|
| 起動（ViaProxy含む、スポーン確認まで） | ▶ 起動 | `!mc start` |
| 退出（サーバー退出＋プロセス停止確認） | ⏹ 退出 | `!mc stop` |
| 再起動 | （未スポーン時に表示） | `!mc restart` |
| 状態確認 | 状態 | `!mc status` |
| チャンク地図＋選択 | 🗺 地図 | `!mc map`（`!mc map wide` で全体） |
| 座標へ移動 | 座標へ移動…（入力フォーム） | `!mc goto x y z` |
| チャンク指定で掘る | チャンク指定で掘る…（入力フォーム） | `!mc dig cx cz` / `!mc dig at x z` |
| 掘削再開（保存済み） | 地図から選択 | `!mc dig resume` |
| 掘削停止 | 掘削停止 | `!mc dig stop` |
| ゲーム内チャット | — | `!mc chat <文章>` |
| 使い方 | 使い方 | `!mc help` |

### 地図でチャンクを選ぶ

Discordの画像はクリックした位置を取得できないため、地図画像（完了・停止中・
後回し・避ける・次候補を色分け、Bot現在位置つき）と**セレクトメニュー**を
組み合わせています。メニューでチャンクを選ぶと地図に白枠が付き、
「ここへ移動」「ここを掘る（走査）」ボタンが出ます。

### 掘削の安全条件

「ここを掘る」を押すと、まずチャンクを走査して
**地面の上面高さ・建築物ブロック数・保護セル・岩盤最上位と掘削下限**を返します。
確認ボタンを押して初めて掘削を開始します。

- 掘削下限は岩盤最上位の1つ上、かつ y=-59 より深く掘らない
- スポナー・宝物庫・チェスト等はそのセルだけ残す（16×16全幅は維持）
- 建築物ブロックが200個を超えるチャンクは掘らない（家・構造物の保護）
- 上面が高すぎる／前回位置から遠い場合は警告を表示
- 掘削中は外部監視（`discord_guard.py` → 既存 `openpit_guard2.dig_chunk`）が
  下限・保護セル・停滞（脱出は数個ブロックのみ）・ツルハシなし停止を見守る
- 足場は置かない（脱出時の数個のみ、脱出後は禁止に戻す）

### 起動時の注意

- 既に起動・入場中なら二重起動しません
- プロセス稼働中でもスポーンできていない場合は、その旨を返して再起動ボタンを出します
- 保存済み掘削の自動再開は無効化してから起動します（指示待ちで待機。
  勝手に遠方へ行ったり掘り始めたりしません）
- ViaProxyが止まっていれば一緒に起動します

サーバーコマンド（`/`で始まるもの）、任意ブロック破壊、アイテム破棄、
権限変更などは受け付けません。全命令は `audit.log` に記録されます
（トークンは記録しません）。許可外ユーザー・チャンネルの命令とボタン操作は
無視して監査ログにだけ残します。

## ユーザー作業（Discord側・初回のみ）

トークンはこのチャットにもDiscordにも貼らないでください。

1. Discord Developer Portal（https://discord.com/developers/applications）で
   **New Application** を作成する
2. 左メニュー **Bot** → **Add Bot** → **Reset Token** でトークンを発行する
   （コピーしたトークンはチャットに貼らず、Linux PCの `register-token.sh` にだけ貼る）
3. Botページで **Message Content Intent** を有効にする
4. **OAuth2 → URL Generator** で scope `bot`、権限は
   **View Channel / Send Messages / Read Message History** だけを選び、
   生成されたURLから自分のサーバーへ招待する
   （ボタン・メニュー・フォームは追加権限なしで動きます）
5. Discordの設定 → 詳細設定 → **開発者モード**を有効にし、
   自分のユーザーID（自分を右クリック→IDをコピー）と、
   命令用チャンネルのID（チャンネルを右クリック→IDをコピー）を控える
6. Linux PCのターミナルで登録する（トークン入力は画面に表示されません）

```bash
cd ~/mc-ros-prototype/discord-bot
./register-token.sh   # トークン、許可ユーザーID、許可チャンネルIDを入力
npm install           # 初回のみ（discord.js、無料）
./start-discord-bot.sh
```

Discordで命令用チャンネルに `!mc status` と送って返事が来れば接続成功です。

## 常駐化（任意）

トークン登録と `npm install` の後に:

```bash
cd ~/mc-ros-prototype/discord-bot
./install-service.sh
systemctl --user status minecraft-discord-bot
journalctl --user -u minecraft-discord-bot -f
```

## テスト（トークンなしで実行可能）

```bash
cd ~/mc-ros-prototype/discord-bot
npm test    # パーサ・許可リスト・走査・地図生成・起動/退出（モック）
npm run check
```

Discord実接続（ボタン・メニュー・フォームの実表示）は、トークン登録後にしか
確認できません。
