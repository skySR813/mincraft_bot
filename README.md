# Minecraft Bot backup (sanitized)

Mineflayer-based Minecraft Java Bot (linux-agent) with GUI/log viewer,
open-pit chunk digging, water-elevator/ladder recovery, no-scaffold rule,
fast `!` game-chat handling, and tiered perception
(near radius 12-16 high frequency / far radius 32 coarse low frequency).

Secrets, tokens, authentication data, logs, state files and world data
are excluded. Copy `linux-agent/agent.env.example` to `agent.env` locally
and set a local token; never commit it.

## ゲーム内チャットの指示

文頭に半角 `!` を付けた指示だけを処理します。受け付けるのは `agent.env` の `MC_CHAT_ALLOW` に書いた名前の人だけです。
書いていないと、誰の指示も受けません（断る理由を本人にささやきで返し、起動時のログにも警告を出します）。

| 指示の例 | 動き |
|---|---|
| `!こっちきて` / `!ついてきて` | 歩き・階段・はしご・水流エレベーターで向かう。掘削は止まる |
| `!水流エレベーターで上がって` / `!はしごで上がって` | 上へ行き、足場に立ったら掘削を再開する |
| `!階段を掘って` | 掘り残した階段の上端から地上まで、穴のすぐ外の壁を削って階段をつなぐ |
| `!掘削を続けて` / `!掘削を止めて` / `!進捗` | 再開・停止・状況 |

## 掘り方

- 上の層から平らに、1か所に立って手が届く範囲をまとめて掘ります。足場ブロックは置きません。
- 1層に1個だけ石を残し、壁ぎわを回るらせん階段にします（`MC_DIG_STAIRS=0` で無効）。階段は、掘り始めた層から下にだけできます。
- 掘る層から落ちたり地上にいたりする時は、階段・はしご・水流で戻ります。道がなければ、これから掘る岩か、穴のすぐ外の壁を階段状に削って戻ります。
- 前に掘り残した岩を片付けたい時は、`chunk_dig` を上の層（例: `yTop=65, yBottom=62, reset=true`）から始め直します。掘り終えた所は飛ばすので、残った岩だけを掘ります。その範囲に自分で作った足場や橋があると、それも掘ります。

## 動きの数字

`opt_metrics.json` の `motion` を30秒ごとに更新します。起動すると0に戻るので、比べたい時は再起動の前に控えてください。
`chunk_dig_state.json` の `skipped` は「掘れずに残っている石の数」です。前の版と違い、空洞は数えません。

| 名前 | 意味 |
|---|---|
| `dugPerMin` | 1分あたりに掘った数 |
| `stalls` | 動くはずの時に、掘りも動きもしないまま2秒たった回数 |
| `falls` / `maxFall` / `lastFall` | 4マス以上落ちた回数・最大の高さ・最後に落ちた場所 |
| `replans` / `deaths` | 経路探索の回数・死亡回数 |
| `tickLossPct` / `loopMaxMs` / `cpuPct` | 直近30秒に捨てた移動計算の割合・最長の固まり・CPU使用率。`tickLossPct` が数%を超えたら、PCの処理が追いついていない |

同じ地形で更新の前後を比べるテストは [tests/lab](tests/lab/README.md) にあります。
