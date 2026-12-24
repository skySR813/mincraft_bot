Minecraft Bot ログ専用Webアプリ

- 既存GUI（3009番）とは別の3010番で動作します。
- agent.jsやgui.jsを変更しないため、このログアプリの起動・再起動でBotを退出させる必要はありません。
- 既存の gui.token を認証に再利用します。トークンをチャットへ貼らないでください。
- 表示対象:
  - Bot実行ログ（agent.out・最新）
  - agent.log
  - decision.log
  - Minecraftサーバーの latest.log
- 1秒ごとに差分だけ取得し、新しい行だけ画面へ追加します。
- 一時停止/再開、自動スクロール、検索、重要イベント等の絞り込みに対応します。
- LAN/Tailscaleのプライベートアドレスからのみ接続できます。インターネットへポート転送しないでください。

起動:
  cd ~/mc-ros-prototype/linux-agent
  ./start-logs.sh

URL表示（Linux PCのターミナル上でのみ表示）:
  cd ~/mc-ros-prototype/linux-agent
  ./show-log-url.sh
