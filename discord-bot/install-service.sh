#!/usr/bin/env bash
# Discord Botをsystemd user unitとして常駐化します。
# トークン登録（./register-token.sh）と npm install の後に実行してください。
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -f discord.env ]; then
  echo "discord.env がありません。先に ./register-token.sh で登録してください。"
  exit 1
fi
if [ ! -d node_modules/discord.js ]; then
  echo "discord.js が未インストールです。先に npm install を実行してください。"
  exit 1
fi
mkdir -p ~/.config/systemd/user
cp minecraft-discord-bot.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now minecraft-discord-bot.service
echo "常駐化しました。状態: systemctl --user status minecraft-discord-bot"
echo "ログ:   journalctl --user -u minecraft-discord-bot -f"
