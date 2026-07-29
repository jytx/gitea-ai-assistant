#!/usr/bin/env bash
# ============================================================================
# 停止后台服务脚本
#
# 用法：bash scripts/stop.sh
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PID_FILE="$PROJECT_ROOT/.run/gitea-assistant.pid"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

# ── 检查是否在运行 ────────────────────────────────────────────────────────
if [ ! -f "$PID_FILE" ]; then
  log "ℹ️  服务未在运行（无 PID 文件）"
  exit 0
fi

PID="$(cat "$PID_FILE" 2>/dev/null || echo '')"
if [ -z "$PID" ]; then
  log "ℹ️  PID 文件为空，清理残留"
  rm -f "$PID_FILE"
  exit 0
fi

if ! kill -0 "$PID" 2>/dev/null; then
  log "ℹ️  进程 $PID 已不存在，清理残留 PID 文件"
  rm -f "$PID_FILE"
  exit 0
fi

# ── 优雅停止 ──────────────────────────────────────────────────────────────
log "🛑 正在停止服务（PID: ${PID}）..."
# 先发 SIGTERM，给进程优雅退出的机会
kill "$PID" 2>/dev/null || true

# 等待最多 10 秒
for i in $(seq 1 10); do
  if ! kill -0 "$PID" 2>/dev/null; then
    break
  fi
  sleep 1
done

# 仍未退出则强制 kill
if kill -0 "$PID" 2>/dev/null; then
  log "⚠️  进程未响应 SIGTERM，强制终止..."
  kill -9 "$PID" 2>/dev/null || true
fi

rm -f "$PID_FILE"
log "✅ 服务已停止"
