#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")"
exec node src/index.js
