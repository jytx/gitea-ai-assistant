#!/usr/bin/env bash
# ============================================================================
# 查看服务运行状态
#
# 用法：bash scripts/status.sh
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PID_FILE="$PROJECT_ROOT/.run/gitea-assistant.pid"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

if [ ! -f "$PID_FILE" ]; then
  log "⚫ 服务未运行（无 PID 文件）"
  exit 1
fi

PID="$(cat "$PID_FILE" 2>/dev/null || echo '')"
if [ -z "$PID" ]; then
  log "⚫ 服务未运行（PID 文件为空）"
  exit 1
fi

if kill -0 "$PID" 2>/dev/null; then
  # 进程存活，展示基本信息
  START_TIME="$(ps -o lstart= -p "$PID" 2>/dev/null | sed 's/^ *//' || echo '未知')"
  log "🟢 服务运行中（PID: ${PID}，启动时间: ${START_TIME}）"
  # 日志最后 5 行，便于快速了解近期状态
  if [ -f "$PROJECT_ROOT/logs/app.log" ]; then
    echo "---"
    echo "近期日志："
    tail -5 "$PROJECT_ROOT/logs/app.log"
  fi
  exit 0
else
  log "🔴 PID 文件存在但进程 $PID 已死亡（残留，可执行 stop.sh 清理）"
  exit 1
fi
