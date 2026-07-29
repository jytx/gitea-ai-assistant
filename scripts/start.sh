#!/usr/bin/env bash
# ============================================================================
# 生产模式后台启动脚本
#
# 流程：构建前端 → 构建后端 → nohup 后台运行 → 日志输出到 logs/
# 用法：bash scripts/start.sh
# ============================================================================
set -euo pipefail

# ── 路径与配置（所有路径基于项目根目录，脚本可从任意位置调用）──
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_ROOT"

PID_FILE="$PROJECT_ROOT/.run/gitea-assistant.pid"
LOG_DIR="$PROJECT_ROOT/logs"
LOG_FILE="$LOG_DIR/app.log"

# ── 辅助函数 ──────────────────────────────────────────────────────────────
log() {
  # 统一的带时间戳日志输出
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

# ── 前置检查 ──────────────────────────────────────────────────────────────
# .env 必须存在（包含 ENCRYPTION_KEY 等必填项）
if [ ! -f "$PROJECT_ROOT/.env" ]; then
  log "❌ 未找到 .env 文件，请先创建（参考 .env.example）"
  exit 1
fi

# 已在运行则拒绝重复启动
if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || echo '')"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    log "⚠️  服务已在运行（PID: ${OLD_PID}），如需重启请先执行 bash scripts/stop.sh"
    exit 1
  fi
  # PID 文件存在但进程已死，清理残留
  rm -f "$PID_FILE"
fi

# ── 准备目录 ──────────────────────────────────────────────────────────────
mkdir -p "$LOG_DIR" "$PROJECT_ROOT/.run"

# ── 构建前端 ──────────────────────────────────────────────────────────────
log "📦 开始构建前端..."
(
  cd "$PROJECT_ROOT/frontend"
  bun run build
)
# vite 默认输出到 frontend/dist，后端 serve 的是 ./public，需要同步
rm -rf "$PROJECT_ROOT/public"
cp -r "$PROJECT_ROOT/frontend/dist" "$PROJECT_ROOT/public"
log "✅ 前端构建完成，已同步到 public/"

# ── 构建后端 ──────────────────────────────────────────────────────────────
log "📦 开始构建后端（tsc 编译）..."
bun run build
log "✅ 后端构建完成"

# ── 后台启动 ──────────────────────────────────────────────────────────────
log "🚀 启动生产服务..."
# nohup 让进程脱离终端；日志重定向到文件（追加模式，保留历史）
nohup bun run dist/index.js >> "$LOG_FILE" 2>&1 &
APP_PID=$!
echo "$APP_PID" > "$PID_FILE"

# ── 启动结果验证 ──────────────────────────────────────────────────────────
sleep 2
if kill -0 "$APP_PID" 2>/dev/null; then
  log "✅ 服务已启动（PID: ${APP_PID}）"
  log "📄 日志文件: ${LOG_FILE}"
  log "🔍 查看实时日志: tail -f ${LOG_FILE}"
else
  log "❌ 服务启动失败，请检查日志: ${LOG_FILE}"
  tail -20 "$LOG_FILE" 2>/dev/null || true
  rm -f "$PID_FILE"
  exit 1
fi
