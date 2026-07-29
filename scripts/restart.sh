#!/usr/bin/env bash
# ============================================================================
# 重启服务（stop + start）
#
# 用法：bash scripts/restart.sh
# 注意：start.sh 会重新构建前后端，如需跳过构建请直接 stop.sh + 手动启动
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "[$(date '+%Y-%m-%d %H:%M:%S')] 🔄 重启服务..."
bash "$SCRIPT_DIR/stop.sh"
bash "$SCRIPT_DIR/start.sh"
