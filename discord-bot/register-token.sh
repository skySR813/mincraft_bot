#!/usr/bin/env bash
# Discord Botトークンを画面に表示せず discord.env (600) へ保存します。
set -euo pipefail
cd "$(dirname "$0")"
umask 077

# DiscordのIDは17〜20桁の数字。ユーザー名形式（例: Name #1234）は登録させない。
valid_id_list() {
  local value="$1" part
  [ -n "$value" ] || return 1
  local IFS=','
  for part in $value; do
    part="$(echo "$part" | tr -d '[:space:]')"
    [[ "$part" =~ ^[0-9]{17,20}$ ]] || return 1
  done
  return 0
}

read_id_list() {
  local prompt="$1" value=""
  while true; do
    echo "$prompt" >&2
    read -r value
    if valid_id_list "$value"; then
      echo "$value"
      return 0
    fi
    echo "IDは17〜20桁の数字です。ユーザー名ではありません。" >&2
    echo "Discordの設定で「開発者モード」を有効にし、右クリック（スマホは長押し）→「IDをコピー」で取得してください。" >&2
  done
}

echo "Discord Botトークンを貼り付けてEnter（入力は表示されません）:"
read -r -s TOKEN
echo
if [ -z "$TOKEN" ]; then echo "トークンが空です。中止しました。"; exit 1; fi
USER_IDS="$(read_id_list "操作を許可するDiscordユーザーID（自分＋リア友、17〜20桁の数字、カンマ区切りで複数可）:")"
CHANNEL_IDS="$(read_id_list "命令を受け付けるチャンネルID（テスト用＋友達サーバーの命令用、17〜20桁の数字、カンマ区切りで複数可）:")"
{
  printf 'DISCORD_BOT_TOKEN=%s\n' "$TOKEN"
  printf 'DISCORD_ALLOWED_USER_IDS=%s\n' "$USER_IDS"
  printf 'DISCORD_ALLOWED_CHANNEL_IDS=%s\n' "$CHANNEL_IDS"
} > discord.env
chmod 600 discord.env
unset TOKEN
echo "登録しました（discord.env、権限600）。起動: ./start-discord-bot.sh"
