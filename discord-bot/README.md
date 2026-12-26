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

## ほかのサーバーへ配布する（友達サーバーなど）

同じBotを複数のDiscordサーバーで同時に使えます。Botは1つのまま、
招待先サーバーごとに「命令用チャンネル」を決め、操作できる人を
許可リスト（数字のユーザーID）で限定します。安全のため、操作できるのは
マイクラサーバーで一緒に遊んでいるリア友だけにしてください。

### 手順

1. **招待URLを作る**（Client ID＝アプリケーションIDは秘密ではありません。
   Developer Portal → アプリケーション → General Information で確認）:

   ```bash
   cd ~/mc-ros-prototype/discord-bot
   ./invite-url.sh          # Client IDを入力すると招待URLを表示
   # または ./invite-url.sh <Client ID>
   ```

   権限は最小限（View Channel / Send Messages / Read Message History、
   scope `bot`）に固定されています。Developer Portalの
   OAuth2 → URL Generator で同じ条件を選んで作っても構いません。

2. **友達サーバーへ招待する**: 招待URLを、そのサーバーの
   管理権限（サーバーの管理）を持つ人に開いてもらい、追加先サーバーを
   選んでもらいます。管理権限がない人はBotを追加できません。

3. **命令用チャンネルを作る**: 友達サーバーに専用チャンネル
   （例: `#マイクラ命令`）を作ります。Botがそのチャンネルを見られる
   権限設定にしてください。

4. **IDを集める**: Discordの設定 → 詳細設定 → **開発者モード**を有効にし、
   - 操作を許可する友達のユーザーID（アイコンを右クリック／長押し →
     「ユーザーIDをコピー」。17〜20桁の数字）
   - 友達サーバーの命令用チャンネルID（チャンネルを右クリック／長押し →
     「チャンネルIDをコピー」）
   - テストサーバー側の自分のユーザーIDと命令用チャンネルIDも同じ方法で

5. **再登録する**（複数IDはカンマ区切り。テスト＋友達の両方を入れる）:

   ```bash
   cd ~/mc-ros-prototype/discord-bot
   ./register-token.sh
   # トークン（表示されません）→
   # 許可ユーザーID: 自分,友達1,友達2 →
   # 命令用チャンネルID: テスト用,友達サーバー用
   ./start-discord-bot.sh
   ```

   既に常駐化（systemd）している場合は
   `systemctl --user restart minecraft-discord-bot` で再起動します。

6. **確認する**: 友達サーバーの命令用チャンネルで、許可した友達が
   `!mc status` と送って返事が来れば成功です。許可していない人の
   命令や、ほかのチャンネルでの命令は無視され、`audit.log` にだけ
   記録されます（誰が・どのサーバー／チャンネルで・何を実行したか）。

### 操作できる人を増減する

`./register-token.sh` を再実行して許可ユーザーID／チャンネルIDを
入れ直し、Botを再起動してください。外した人はその時点から操作できません。

### 安全注意

- 操作できるのはリア友だけに限定し、許可リストに入れる前に本人確認する
- トークンは誰にも共有しない（招待に必要なのは招待URLだけ。
  Client IDは秘密ではないが、トークンは絶対に渡さない）
- Botを招待できるのはサーバー管理権限者だけ。知らないサーバーへ
  勝手に追加されないよう、Developer Portal → Bot の
  **Public Bot** をOFFにしておく（OFFでも、自分が管理権限を持つ
  サーバーへの招待や、管理者へのURL共有による追加は可能。
  追加できない場合は一時的にONにして追加後すぐOFFに戻す）
- 命令用チャンネルは関係者だけが見られる設定にするとより安全

## 特殊な要求をMuseへ回す（!mc ask）

定型コマンドで対応できない要求は、Muse（無課金方式。有料の外部AI APIは
使いません）へ回せます。許可ユーザー・許可チャンネルのみ使えます。

```
!mc ask 近くの家を壊さずに、次に掘れる16×16を探してほしい
!mc muse 岩盤の窪みに詰まった。脱出して掘削を再開して
!mc ask status        # 未処理件数と直近の要求の状態
```

流れ:

1. Discord Botが即座に受付返信をし、要求を Linux PC の
   `muse_queue.jsonl` へ追記します（要求ID、時刻、ユーザー、サーバー／
   チャンネル、要求文、受付時点のBot状態スナップショット）。
   サーバーコマンド（`/`始まり）やトークン等の秘密情報らしきものを含む
   要求は受け付けません。監査ログにも要求文は残しません。
2. Muse側の軽量な監視（hook）がキューの新規行だけを検知して起きるため、
   要求がない間はトークンを消費しません。Museは状況を確認し、
   既存の安全条件（16×16全幅／岩盤下限より深く掘らない／スポナー等は
   そのセルだけ残す／足場は置かない、脱出・移動時の数個のみ例外／
   家・建築物とその周辺の土地を壊さない／前回位置の周辺限定／
   許可範囲外の操作は実行前に確認）の中で判断・操作します。
3. Museは結果を `muse_outbox.jsonl` へ書き、Discord Botが元の
   チャンネルへ1回だけ投稿します（投稿済みは `muse_sent.jsonl` に記録し
   重複投稿しません。許可チャンネル以外へは投稿しません）。

破壊的・不可逆な操作や範囲が曖昧な要求では、Museは実行せず
確認質問を返します。その場合は、答えを新しい `!mc ask` で送ってください。

### Muse側の処理手順（運用メモ）

```bash
cd ~/mc-ros-prototype/discord-bot
node src/muse-tools.js pending   # 未処理の要求（JSON行）
node src/muse-tools.js list      # 全要求と状態
node src/muse-tools.js reply <要求ID> in_progress '確認しています'
node src/muse-tools.js reply <要求ID> question 'どの範囲まで掘ってよいですか？'
node src/muse-tools.js reply <要求ID> done '対応結果…'
node src/muse-tools.js reply <要求ID> refused '対応できない理由…'
```

- 処理済みマークは「done／refused の返信を書くこと」です。
  question は回答待ち、in_progress は対応中を表します。
- 要求文は許可ユーザーの依頼として扱いますが、安全条件とユーザーの
  最新指示が優先します。条件に反する要求は実行せず、理由を返します。
- ゲーム内チャットの非定型指示用 `ai_chat_queue.jsonl` とは別キューです。
  こちらはDiscord発の特殊要求専用で、混ぜません。
- `muse_queue.jsonl` / `muse_outbox.jsonl` / `muse_sent.jsonl` は
  実データのためGitHubへpushしません（.gitignore済み）。
