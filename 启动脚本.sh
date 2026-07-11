#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROCTOR_DIR="$ROOT_DIR/监考端"

PROCTOR_PORT="${PROCTOR_PORT:-3000}"
AUTO_OPEN="${AUTO_OPEN:-1}"
AUTO_KILL_PORT="${AUTO_KILL_PORT:-0}"

PIDS=()

info() {
  printf '\033[1;34m[启动脚本]\033[0m %s\n' "$1"
}

warn() {
  printf '\033[1;33m[提醒]\033[0m %s\n' "$1"
}

fail() {
  printf '\033[1;31m[错误]\033[0m %s\n' "$1" >&2
  exit 1
}

cleanup() {
  if ((${#PIDS[@]} > 0)); then
    printf '\n'
    info "正在关闭已启动的服务..."
    for pid in "${PIDS[@]}"; do
      if kill -0 "$pid" >/dev/null 2>&1; then
        kill "$pid" >/dev/null 2>&1 || true
      fi
    done
    wait "${PIDS[@]}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

need_command() {
  local cmd="$1"
  local tip="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    fail "缺少命令：$cmd。$tip"
  fi
}

port_in_use() {
  local port="$1"
  command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
}

show_port_owner() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN || true
  fi
}

# 找到占用端口的进程 PID 列表（去重）
list_port_pids() {
  local port="$1"
  if ! command -v lsof >/dev/null 2>&1; then
    return 0
  fi
  lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null | sort -u
}

# 结束占用端口的进程：先 SIGTERM，等 3 秒；还没释放就 SIGKILL
kill_port_occupant() {
  local port="$1"
  local label="$2"

  if ! command -v lsof >/dev/null 2>&1; then
    fail "缺少 lsof，无法自动释放端口 $port。请安装 lsof 或手动结束占用进程。"
  fi

  local pids=()
  while IFS= read -r pid; do
    [[ -n "$pid" ]] && pids+=("$pid")
  done < <(list_port_pids "$port")

  if ((${#pids[@]} == 0)); then
    return 0
  fi

  info "$label 端口 $port 被占用，准备结束进程：${pids[*]}"
  show_port_owner "$port" || true

  for pid in "${pids[@]}"; do
    kill -0 "$pid" >/dev/null 2>&1 || continue
    kill "$pid" >/dev/null 2>&1 || true
  done

  for ((i = 1; i <= 3; i++)); do
    if ! port_in_use "$port"; then
      info "$label 端口 $port 已释放。"
      return 0
    fi
    sleep 1
  done

  warn "$label 占用进程未在 3 秒内退出，改用 SIGKILL 强制结束。"
  for pid in "${pids[@]}"; do
    kill -0 "$pid" >/dev/null 2>&1 || continue
    kill -9 "$pid" >/dev/null 2>&1 || true
  done
  sleep 1

  if port_in_use "$port"; then
    show_port_owner "$port" || true
    fail "$label 端口 $port 仍被占用，无法释放。请手动结束后重试。"
  fi
  info "$label 端口 $port 已释放（强制结束）。"
}

wait_for_url() {
  local url="$1"
  local timeout_seconds="$2"

  if ! command -v curl >/dev/null 2>&1; then
    warn "未找到 curl，跳过服务可用性检测。"
    return 0
  fi

  info "等待服务就绪：$url"
  for ((i = 1; i <= timeout_seconds; i++)); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done

  return 1
}

show_candidate_addresses() {
  local found="0"
  while IFS= read -r address; do
    [[ -n "$address" ]] || continue
    info "考生端填写：${address}:${PROCTOR_PORT}"
    found="1"
  done < <(
    node -e '
      const os = require("os");
      const addresses = new Set();
      for (const entries of Object.values(os.networkInterfaces())) {
        for (const item of entries || []) {
          if (item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254.")) {
            addresses.add(item.address);
          }
        }
      }
      process.stdout.write([...addresses].join("\n") + (addresses.size ? "\n" : ""));
    '
  )
  if [[ "$found" != "1" ]]; then
    warn "未找到局域网 IPv4。请确认监考电脑热点已开启，再重新启动。"
  fi
}

check_environment() {
  [[ -d "$PROCTOR_DIR" ]] || fail "找不到监考端目录：$PROCTOR_DIR"

  need_command node "请先安装 Node.js 18 或以上版本。"
  need_command npm "请先安装 npm。"

  local node_major
  node_major="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || printf '0')"
  if ((node_major < 18)); then
    fail "当前 Node.js 版本低于 18，请升级后再启动。当前版本：$(node -v 2>/dev/null || printf 'unknown')"
  fi

  if port_in_use "$PROCTOR_PORT"; then
    if [[ "$AUTO_KILL_PORT" == "1" ]]; then
      kill_port_occupant "$PROCTOR_PORT" "监考端"
    else
      warn "监考端端口 $PROCTOR_PORT 已被占用："
      show_port_owner "$PROCTOR_PORT"
      fail "请关闭占用进程，或这样换端口启动：PROCTOR_PORT=3001 ./启动脚本.sh"
    fi
  fi
}

start_proctor() {
  info "启动监考端后端 + 监考端前端页面（http://127.0.0.1:${PROCTOR_PORT}/admin）"
  (
    cd "$PROCTOR_DIR"
    PORT="$PROCTOR_PORT" npm start
  ) &
  PIDS+=("$!")
}

main() {
  check_environment

  start_proctor

  if ! wait_for_url "http://127.0.0.1:${PROCTOR_PORT}/admin" 30; then
    warn "30 秒内没有检测到监考端就绪，请检查上面的报错。"
  fi

  info "监考端管理页：http://127.0.0.1:${PROCTOR_PORT}/admin"
  show_candidate_addresses

  if [[ "$AUTO_OPEN" == "1" ]] && command -v open >/dev/null 2>&1; then
    open "http://127.0.0.1:${PROCTOR_PORT}/admin" >/dev/null 2>&1 || true
  fi

  printf '\n'
  info "监考端启动命令已执行。按 Ctrl+C 会关闭监考端。"
  wait "${PIDS[@]}"
}

main "$@"
