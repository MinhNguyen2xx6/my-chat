#!/usr/bin/env bash
# Backup MongoDB Atlas về máy này, giữ 7 ngày. Cần: mongodump (MongoDB Database Tools)
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source .env; set +a

URI="${MONGODB_CONNECTION_STRING:-${MONGODB_URI:-}}"
if [ -z "$URI" ]; then
  echo "Lỗi: thiếu biến MONGODB_CONNECTION_STRING trong .env" >&2
  exit 1
fi

DEST="$HOME/backups/mongodb/$(date +%F)"
mkdir -p "$DEST"
mongodump --uri="$URI" --out="$DEST"
find "$HOME/backups/mongodb" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} +
echo "Backup xong: $DEST"
