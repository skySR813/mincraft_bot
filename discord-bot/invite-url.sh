#!/usr/bin/env bash
# 招待URLを表示します。Client ID（アプリケーションID）は秘密ではありません。
# トークンは使いません。使い方: ./invite-url.sh [Client ID]
set -euo pipefail
cd "$(dirname "$0")"
exec node src/invite.js "$@"
