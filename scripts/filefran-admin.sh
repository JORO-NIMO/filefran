#!/usr/bin/env bash

# ==============================================================================
# FileFran Universal Remote Administration Shell Script
# Runs on ANY computer with curl and jq installed (Linux, macOS, WSL)
#
# Usage:
#   export FILEFRAN_HOST="https://filefran.safespaceshub.com"
#   export FILEFRAN_KEY="ffran_master_safespaces_2026"
#   ./scripts/filefran-admin.sh status
#   ./scripts/filefran-admin.sh users
#   ./scripts/filefran-admin.sh backup
#   ./scripts/filefran-admin.sh restart
# ==============================================================================

set -e

HOST="${FILEFRAN_HOST:-https://filefran.safespaceshub.com}"
KEY="${FILEFRAN_KEY:-}"
if [ -z "$KEY" ]; then
  echo "Error: FILEFRAN_KEY environment variable is required." >&2
  exit 1
fi
CMD="${1:-help}"

case "$CMD" in
  status)
    echo "Querying FileFran server health: $HOST"
    curl -s -H "X-FileFran-Admin-Key: $KEY" "$HOST/api/v1/admin/system/status"
    echo ""
    ;;
  users)
    echo "Listing developer accounts: $HOST"
    curl -s -H "X-FileFran-Admin-Key: $KEY" "$HOST/api/v1/admin/accounts"
    echo ""
    ;;
  backup)
    OUTPUT="filefran_backup_$(date +%Y%m%d_%H%M%S).sqlite"
    echo "Downloading SQLite database snapshot to $OUTPUT..."
    curl -f -H "X-FileFran-Admin-Key: $KEY" "$HOST/api/v1/admin/system/backup" -o "$OUTPUT"
    echo "Backup saved: $OUTPUT ($(ls -lh "$OUTPUT" | awk '{print $5}'))"
    ;;
  restart)
    echo "Restarting FileFran server..."
    curl -s -X POST -H "X-FileFran-Admin-Key: $KEY" "$HOST/api/v1/admin/system/restart"
    echo ""
    ;;
  clear-cache)
    echo "Clearing transformed image variants cache..."
    curl -s -X POST -H "X-FileFran-Admin-Key: $KEY" "$HOST/api/v1/admin/system/clear-cache"
    echo ""
    ;;
  logs)
    LINES="${2:-50}"
    curl -s -H "X-FileFran-Admin-Key: $KEY" "$HOST/api/v1/admin/system/logs?lines=$LINES"
    echo ""
    ;;
  *)
    echo "Usage: ./filefran-admin.sh [status|users|backup|restart|clear-cache|logs]"
    ;;
esac