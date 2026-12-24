#!/usr/bin/env bash
# Discord Botトークンを画面に表示せず discord.env (600) へ保存します。
set -euo pipefail
cd "$(dirname "$0")"
umask 077
echo "Discord Botトークンを貼り付けてEnter（入力は表示されません）:"
read -r -s TOKEN
echo
if [ -z "$TOKEN" ]; then echo "トークンが空です。中止しました。"; exit 1; fi
echo "許可する自分のDiscordユーザーID（数字）:"
read -r USER_IDS
echo "命令を受け付けるチャンネルID（数字、カンマ区切りで複数可）:"
read -r CHANNEL_IDS
{
  printf 'DISCORD_BOT_TOKEN=%s\n' "$TOKEN"
  printf 'DISCORD_ALLOWED_USER_IDS=%s\n' "$USER_IDS"
  printf 'DISCORD_ALLOWED_CHANNEL_IDS=%s\n' "$CHANNEL_IDS"
} > discord.env
chmod 600 discord.env
unset TOKEN
echo "登録しました（discord.env、権限600）。起動: ./start-discord-bot.sh"
