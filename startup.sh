#!/usr/bin/env bash
# ============================================================================
#  node-ips 守护 / 开机自启脚本
# ============================================================================
#  用法：
#    ./startup.sh              启动 node-ips 并守护（进程退出自动重启），同时设置开机自启
#    ./startup.sh status       查看当前状态
#    ./startup.sh close        关闭 node-ips（停止进程与守护；开机自启仍保留，VPS 重启后会再次启动）
#    ./startup.sh restart      重启 node-ips（修改 .env 后使用）
#    ./startup.sh restore      关闭 node-ips，并撤销守护与开机自启（恢复到未安装状态）
#
#  原理：
#    守护   后台循环运行 index.js，node-ips 意外退出后按 RESTART_DELAY 自动重启；
#           若连续快速退出（通常是配置问题），重启间隔会逐次翻倍以免刷屏；
#           另外每隔 HEALTH_CHECK_INTERVAL 秒（默认 1 小时）向本机 node-ips 发一次请求做健康检查，
#           连续 2 次无响应说明“进程还在但已卡死”，守护进程会停止并重启它；
#    自启   在当前用户的 crontab 中写入一行 "@reboot ... startup.sh boot"，开机 / 重启后
#           由 cron 延迟 BOOT_DELAY 秒再执行启动；启动是幂等的，cron 重复触发不会产生多个实例。
#
#  运行期间产生的文件都在项目目录的 run/ 下：
#    run/node-ips.log   node-ips 与守护进程的日志（超过 LOG_MAX_BYTES 轮转为 node-ips.log.1）
#    run/guard.pid      守护进程 PID    run/node.pid  node-ips 进程 PID
#    run/node.bin       自动检测到的 node 路径    run/restarts  已重启次数
#
#  可修改配置：直接修改下面几行，或在运行时用环境变量覆盖（例如 BOOT_DELAY=5 ./startup.sh）
# ============================================================================
BOOT_DELAY="${BOOT_DELAY:-2}"               # 开机 / 重启后延迟多少秒启动 node-ips（默认 2 秒）
RESTART_DELAY="${RESTART_DELAY:-3}"         # node-ips 退出后间隔多少秒重启（最小 1 秒）
MAX_RESTART_DELAY="${MAX_RESTART_DELAY:-300}"   # 连续快速退出时重启间隔的上限（秒）
HEALTH_CHECK_INTERVAL="${HEALTH_CHECK_INTERVAL:-3600}"   # 每隔多少秒做一次健康检查（默认 3600 秒 = 1 小时；0 为关闭）
START_TIMEOUT="${START_TIMEOUT:-15}"       # 启动后最多等待多少秒确认 node-ips 就绪
NODE_BIN="${NODE_BIN:-}"                    # node 可执行文件路径；留空自动检测（检测成功后会记住）
LOG_MAX_BYTES="${LOG_MAX_BYTES:-1048576}"   # 日志文件超过该大小（字节）时轮转

set -u

# ------------------------------ 路径与常量 ------------------------------
SELF="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || echo "${BASH_SOURCE[0]}")"
SCRIPT_NAME="$(basename "$SELF")"
APP_DIR="$(cd "$(dirname "$SELF")" && pwd -P)"
ENV_FILE="$APP_DIR/.env"
RUN_DIR="$APP_DIR/run"
LOG_FILE="$RUN_DIR/node-ips.log"
GUARD_PID_FILE="$RUN_DIR/guard.pid"
NODE_PID_FILE="$RUN_DIR/node.pid"
NODE_BIN_FILE="$RUN_DIR/node.bin"
RESTARTS_FILE="$RUN_DIR/restarts"
CRON_TAG="node-ips-autostart"       # crontab 中本脚本写入行的唯一标记（用于识别与撤销）
FAST_EXIT_SEC=5                     # 运行不足这么多秒就退出，视为“快速退出”
HEALTH_RETRY_DELAY=5               # 健康检查第一次无响应后，隔多少秒再检查一次
BASH_PATH="$(command -v bash 2>/dev/null || echo /bin/bash)"

# ------------------------------ 通用输出 ------------------------------
say()  { printf '%s\n' "$*"; }                                  # 普通输出（status 等）
warn() { printf '[startup.sh] 提示：%s\n' "$*" >&2; }          # 警告，不中断
die()  { log "[startup.sh] 错误：$*"; exit 1; }                  # 致命错误，退出码 1
log()  {                                                        # 同时写到终端与日志文件（cron 环境下终端为 /dev/null）
  local line
  line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  printf '%s\n' "$line"
  if [ -d "$RUN_DIR" ]; then printf '%s\n' "$line" >>"$LOG_FILE" 2>/dev/null; fi
}
is_uint() { case "$1" in ''|*[!0-9]*) return 1;; esac; return 0; }

# ------------------------------ 配置校验 ------------------------------
is_uint "$BOOT_DELAY"       || { warn "BOOT_DELAY=$BOOT_DELAY 不是非负整数，改用默认值 2"; BOOT_DELAY=2; }
is_uint "$RESTART_DELAY"    || { warn "RESTART_DELAY=$RESTART_DELAY 不是非负整数，改用默认值 3"; RESTART_DELAY=3; }
[ "$RESTART_DELAY" -ge 1 ]  || RESTART_DELAY=1
is_uint "$MAX_RESTART_DELAY" || MAX_RESTART_DELAY=300
is_uint "$HEALTH_CHECK_INTERVAL" || HEALTH_CHECK_INTERVAL=3600
is_uint "$START_TIMEOUT"    || START_TIMEOUT=15
is_uint "$LOG_MAX_BYTES"    || LOG_MAX_BYTES=1048576

# ------------------------------ 进程识别 ------------------------------
proc_cmdline() {  # 打印进程命令行（参数以空格分隔），进程不存在时返回非 0
  if [ -r "/proc/$1/cmdline" ]; then tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null; else ps -p "$1" -o args= 2>/dev/null; fi
}
proc_comm() {     # 打印进程名（如 node、cron），进程不存在时返回非 0
  if [ -r "/proc/$1/comm" ]; then cat "/proc/$1/comm" 2>/dev/null; else ps -p "$1" -o comm= 2>/dev/null; fi
}
proc_cwd() {      # 打印进程工作目录（无权限读取时为空）
  if [ -e "/proc/$1/cwd" ]; then readlink "/proc/$1/cwd" 2>/dev/null; fi
}
proc_exe() {      # 打印进程的可执行文件真实路径（无权限读取时为空；程序升级后可能带“ (deleted)”后缀）
  readlink "/proc/$1/exe" 2>/dev/null
}
pid_alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }
uptime_of() {     # 进程已运行时间，形如 10:05:01
  local et; et="$(ps -p "$1" -o etime= 2>/dev/null | tr -d ' ')"
  [ -n "$et" ] && printf '，已运行 %s' "$et"
}

# 守护进程：命令行包含“<项目目录>/startup.sh supervise”
is_guard_pid() {
  local cmd
  pid_alive "$1" || return 1
  cmd="$(proc_cmdline "$1")" || return 1
  case "$cmd" in *"$APP_DIR/$SCRIPT_NAME supervise"*) return 0;; esac
  return 1
}

# node-ips 进程：node 可执行文件 + 命令行含 index.js +（用了本项目的绝对路径，或工作目录是本项目）
# 注意：Node >= 20 的进程名（comm）是 MainThread 而不是 node，因此按可执行文件判断，
# 读不到可执行文件（非 root 查看其他用户的进程）时才退回按进程名判断
is_node_pid() {
  local cmd exe
  pid_alive "$1" || return 1
  exe="$(proc_exe "$1")"; exe="${exe% (deleted)}"; exe="${exe##*/}"
  case "$exe" in
    node|nodejs) ;;
    '') case "$(proc_comm "$1")" in node|nodejs|MainThread) ;; *) return 1;; esac ;;
    *) return 1 ;;                                   # vim index.js 之类的无关进程
  esac
  cmd="$(proc_cmdline "$1")" || return 1
  case "$cmd" in *index.js*) ;; *) return 1;; esac
  case "$cmd" in *"$APP_DIR/index.js"*) return 0;; esac
  [ "$(proc_cwd "$1")" = "$APP_DIR" ]
}

read_pid_file() {  # $1=pid 文件 $2=校验函数；文件中的 pid 仍有效时输出 pid 并返回 0
  local pid
  pid="$(cat "$1" 2>/dev/null || true)"
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  "$2" "$pid" || return 1
  printf '%s' "$pid"
}
guard_pid() { read_pid_file "$GUARD_PID_FILE" is_guard_pid; }
node_pid()  { read_pid_file "$NODE_PID_FILE" is_node_pid; }

# 查找不是 $1（守护进程记录的 node-ips 进程，可为空）的其他 node-ips 进程，例如手动 npm start 启动的
find_stray_node_pids() {
  local pid
  for pid in /proc/[0-9]*; do
    pid="${pid#/proc/}"
    [ "$pid" = "${1:-}" ] && continue
    is_node_pid "$pid" && printf '%s\n' "$pid"
  done
  return 0
}

stop_node() {  # 优雅停止 node-ips 进程：先 TERM，5 秒内未退出则 KILL
  local pid="$1" i
  pid_alive "$pid" || return 0
  kill "$pid" 2>/dev/null
  for i in 1 2 3 4 5; do pid_alive "$pid" || return 0; sleep 1; done
  kill -9 "$pid" 2>/dev/null
  log "node-ips（PID $pid）未响应 TERM 信号，已强制结束"
}

# ------------------------------ node 路径检测 ------------------------------
resolve_node() {
  local c
  if [ -n "$NODE_BIN" ]; then
    [ -x "$NODE_BIN" ] || die "NODE_BIN=$NODE_BIN 不是可执行文件，请修改脚本顶部的 NODE_BIN"
    return 0
  fi
  # 优先使用上次检测成功的 node：cron 环境的 PATH 很精简，/usr/local/bin、nvm 目录都不在其中
  if [ -s "$NODE_BIN_FILE" ]; then
    c="$(cat "$NODE_BIN_FILE" 2>/dev/null || true)"
    if [ -n "$c" ] && [ -x "$c" ]; then NODE_BIN="$c"; return 0; fi
    rm -f "$NODE_BIN_FILE"
  fi
  # 查找顺序：PATH → 常见安装位置 → nvm 安装目录（cron / sudo 环境下 HOME 可能为空，做个兜底）
  local home="${HOME:-/root}" c
  for c in "$(command -v node 2>/dev/null)" /usr/local/bin/node /usr/bin/node /bin/node /usr/local/sbin/node \
           /snap/bin/node /usr/local/nodejs/bin/node /opt/node/bin/node \
           "$home"/.nvm/versions/node/*/bin/node /root/.nvm/versions/node/*/bin/node /home/*/.nvm/versions/node/*/bin/node; do
    if [ -n "$c" ] && [ -x "$c" ]; then NODE_BIN="$c"; return 0; fi
  done
  return 1
}

# ------------------------------ 开机自启（crontab） ------------------------------
cron_lines_with_tag() { crontab -l 2>/dev/null | grep -F -- "$CRON_TAG" || true; }
autostart_line()     { printf '@reboot %s "%s" boot >/dev/null 2>&1 # %s' "$BASH_PATH" "$SELF" "$CRON_TAG"; }
cron_daemon_running() {  # 是否有名为 cron / crond 的进程
  local f c
  for f in /proc/[0-9]*/comm; do
    c="$(cat "$f" 2>/dev/null || true)"
    case "$c" in cron|crond) return 0;; esac
  done
  return 1
}

install_autostart() {  # 幂等：已是目标内容则不改动；否则替换掉本脚本的旧行，其他 cron 任务原样保留
  local want rest
  if ! command -v crontab >/dev/null 2>&1; then
    warn "未检测到 crontab 命令，无法设置开机自启。请安装 cron 后重新运行本脚本（Debian/Ubuntu: apt install cron；CentOS: yum install cronie；Alpine: apk add dcron）"
    return 1
  fi
  want="$(autostart_line)"
  if [ "$(cron_lines_with_tag)" = "$want" ]; then return 0; fi
  rest="$(crontab -l 2>/dev/null | grep -vF -- "$CRON_TAG" || true)"
  if [ -n "$rest" ]; then printf '%s\n%s\n' "$rest" "$want" | crontab - 2>/dev/null
  else printf '%s\n' "$want" | crontab - 2>/dev/null; fi
  if [ "$(cron_lines_with_tag)" != "$want" ]; then warn "写入 crontab 失败，开机自启未设置"; return 1; fi
  log "已设置开机自启（crontab @reboot，延迟 ${BOOT_DELAY} 秒）：$want"
  # crontab 写好了但 cron 服务没在运行，开机时不会触发
  if [ "$(id -u)" = 0 ] && ! cron_daemon_running; then
    warn "cron 服务似乎没有在运行，开机自启可能不生效，请执行：systemctl enable --now cron（或 service cron start）"
  fi
}

remove_autostart() {
  local rest
  command -v crontab >/dev/null 2>&1 || return 0
  rest="$(crontab -l 2>/dev/null | grep -vF -- "$CRON_TAG" || true)"
  if [ -z "$rest" ]; then
    crontab -r 2>/dev/null || true          # 删掉本脚本写入的行后已没有其他内容，直接移除 crontab
  else
    printf '%s\n' "$rest" | crontab - 2>/dev/null || { warn "撤销 crontab 失败，请手动执行 crontab -e 删除含 $CRON_TAG 的行"; return 1; }
  fi
  return 0
}

# ------------------------------ 守护进程（后台循环） ------------------------------
NODE_PID=""; SLEEP_PID=""; RESTARTS=0; WATCHDOG_PID=""

interruptible_sleep() {  # 可被信号打断的 sleep（前台 sleep 会把 trap 的处理推迟到 sleep 结束）
  SLEEP_PID=""
  sleep "$1" & SLEEP_PID=$!
  wait "$SLEEP_PID" 2>/dev/null
  SLEEP_PID=""
}
rotate_log() {
  local size
  size="$(wc -c 2>/dev/null <"$LOG_FILE" || echo 0)"
  if [ "${size:-0}" -gt "$LOG_MAX_BYTES" ]; then mv -f "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || true; fi
}
on_guard_signal() {  # 守护进程收到 TERM / INT：停止 node-ips，清理 pid 文件后退出
  trap '' TERM INT
  [ -n "$WATCHDOG_PID" ] && kill "$WATCHDOG_PID" 2>/dev/null
  stop_node "$NODE_PID"
  [ -n "$SLEEP_PID" ] && kill "$SLEEP_PID" 2>/dev/null
  rm -f "$GUARD_PID_FILE" "$NODE_PID_FILE" "$RESTARTS_FILE"
  log "守护进程已停止，node-ips 已关闭"
  exit 0
}

# 健康检查探针：向本机 node-ips 的伪装页发一个 GET，能收到任意 HTTP 响应（状态码不限）即为健康；
# 超时 / 连接被拒 / 连接中断都返回非 0。用 node 自身实现，不依赖 curl；HTTPS 时跳过证书校验
HEALTH_PROBE='const http = require("http"), https = require("https");
const tls = process.argv[1] === "1", port = Number(process.argv[2]);
const req = (tls ? https : http).get({ host: "127.0.0.1", port, path: "/", timeout: 5000, rejectUnauthorized: false }, (res) => { res.resume(); process.exit(0); });
req.on("timeout", () => { req.destroy(); process.exit(1); });
req.on("error", () => process.exit(1));'
node_healthy() {
  local port tls
  port="${PORT:-$(env_value PORT 3000)}"                    # 与 index.js 一致：环境变量优先于 .env
  case "$(printf '%s' "${TLS_ENABLE:-$(env_value TLS_ENABLE false)}" | tr 'A-Z' 'a-z')" in true|1|yes|on) tls=1 ;; *) tls=0 ;; esac
  "$NODE_BIN" -e "$HEALTH_PROBE" "$tls" "$port" >/dev/null 2>&1
}

# 健康检查守护：每 HEALTH_CHECK_INTERVAL 秒探测一次；连续 2 次无响应说明进程还在但已卡死，
# 停止它，让主循环按“进程退出”的正常流程重启。等待按不超过 30 秒分段，每段醒来先确认守护进程
# 还在（守护进程被 kill -9 时，本子进程最多 30 秒后自行退出，不会遗留）
health_watchdog() {
  local guard_pid="$$" sleep_pid="" elapsed=0 slice   # 子 shell 里 $$ 仍是守护进程的 PID
  trap 'kill "$sleep_pid" 2>/dev/null; exit 0' TERM INT
  slice=$((HEALTH_CHECK_INTERVAL < 30 ? HEALTH_CHECK_INTERVAL : 30))
  while true; do
    elapsed=0; remaining=0
    while [ "$elapsed" -lt "$HEALTH_CHECK_INTERVAL" ]; do
      remaining=$((HEALTH_CHECK_INTERVAL - elapsed))
      [ "$remaining" -gt "$slice" ] && remaining="$slice"
      sleep "$remaining" & sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null; sleep_pid=""
      kill -0 "$guard_pid" 2>/dev/null || exit 0
      elapsed=$((elapsed + remaining))
    done
    if ! node_healthy; then
      log "健康检查：本机 node-ips 无响应，${HEALTH_RETRY_DELAY} 秒后再检查一次"
      interruptible_sleep "$HEALTH_RETRY_DELAY"
      if ! node_healthy; then
        log "健康检查：连续 2 次无响应（PID $NODE_PID 仍在但已卡死），停止并重新启动 node-ips"
        stop_node "$NODE_PID"
        return 0
      fi
      log "健康检查：复查正常"
    fi
  done
}

# 命令行与守护进程相同的进程（守护进程本身 + 它的健康检查子进程），每行一个 pid
find_guard_like_pids() {
  local p
  for p in /proc/[0-9]*; do
    p="${p#/proc/}"
    case "$(proc_cmdline "$p")" in *"$APP_DIR/$SCRIPT_NAME supervise"*) printf '%s\n' "$p" ;; esac
  done
  return 0
}
# 遗留的守护子进程：命令行与守护进程相同，但既不是当前有效的守护进程本身，也不是它的直接子进程
# （守护进程被 kill -9 后，它拉起的健康检查子进程会短暂残留）
find_orphan_guard_pids() {
  local p ppid kept
  kept="$(guard_pid || true)"
  for p in $(find_guard_like_pids); do
    [ "$p" = "$kept" ] && continue
    [ "$p" = "$$" ] && continue
    if [ -n "$kept" ]; then
      ppid="$(awk '/^PPid/{print $2}' "/proc/$p/status" 2>/dev/null || true)"
      [ "$ppid" = "$kept" ] && continue
    fi
    printf '%s\n' "$p"
  done
  return 0
}
sweep_orphan_guards() {  # 结束遗留的守护子进程；在 start / close / restore 中调用
  local p
  for p in $(find_orphan_guard_pids); do
    kill "$p" 2>/dev/null && log "已清理遗留的守护子进程（PID $p）"
  done
  return 0
}

do_supervise() {
  mkdir -p "$RUN_DIR" 2>/dev/null || exit 1
  cd "$APP_DIR" || exit 1
  resolve_node || { log "未找到 node 可执行文件，守护进程退出"; exit 1; }
  echo "$$" >"$GUARD_PID_FILE"
  trap 'on_guard_signal' TERM INT
  local rc=0 ran=0 started=0 fast=0 delay=0 backoff=0 health_note=""
  if [ "$HEALTH_CHECK_INTERVAL" -gt 0 ]; then health_note="，每 ${HEALTH_CHECK_INTERVAL} 秒做一次健康检查"; fi
  log "守护进程已运行（PID $$，node：$NODE_BIN），开始守护 node-ips${health_note}"
  while true; do
    rotate_log
    "$NODE_BIN" "$APP_DIR/index.js" >>"$LOG_FILE" 2>&1 &
    NODE_PID=$!
    echo "$NODE_PID" >"$NODE_PID_FILE"
    WATCHDOG_PID=""
    if [ "$HEALTH_CHECK_INTERVAL" -gt 0 ]; then health_watchdog & WATCHDOG_PID=$!; fi
    started=$SECONDS
    wait "$NODE_PID"           # 等待 node-ips 退出；收到信号时 trap 会先处理并退出，不会返回到这里
    rc=$?
    NODE_PID=""
    if [ -n "$WATCHDOG_PID" ]; then kill "$WATCHDOG_PID" 2>/dev/null; wait "$WATCHDOG_PID" 2>/dev/null; WATCHDOG_PID=""; fi
    rm -f "$NODE_PID_FILE"
    ran=$((SECONDS - started))
    RESTARTS=$((RESTARTS + 1))
    echo "$RESTARTS" >"$RESTARTS_FILE"
    if [ "$ran" -lt "$FAST_EXIT_SEC" ]; then fast=$((fast + 1)); else fast=0; fi
    backoff=$((fast < 5 ? fast : 5))               # 连续快速退出：间隔按 2 的幂拉长，上限 MAX_RESTART_DELAY
    delay=$((RESTART_DELAY << backoff))
    [ "$delay" -gt "$MAX_RESTART_DELAY" ] && delay="$MAX_RESTART_DELAY"
    log "node-ips 已退出（运行 ${ran} 秒，退出码 $rc），${delay} 秒后重启（累计重启 $RESTARTS 次）"
    if [ "$fast" -ge 3 ]; then
      log "node-ips 频繁退出，通常是配置问题（端口被占用 / 证书路径或权限错误 / .env 格式错误），请检查日志：$LOG_FILE"
    fi
    interruptible_sleep "$delay"
  done
}

spawn_guard() {
  local launcher="nohup"
  command -v setsid >/dev/null 2>&1 && launcher="nohup setsid"   # 新会话运行，SSH 断开也不受影响
  # shellcheck disable=SC2086
  $launcher "$BASH_PATH" "$SELF" supervise >/dev/null 2>&1 </dev/null &
  disown 2>/dev/null || true
}

wait_started() {  # $1=启动前日志行数；等 node-ips 打印“已启动”即成功，打印“已退出”或守护进程消失即失败
  local base="$1" i from gpid fresh
  for i in $(seq 1 20); do
    sleep 0.2
    guard_pid >/dev/null && break
  done
  guard_pid >/dev/null || { log "守护进程未能启动"; return 1; }
  for i in $(seq 1 $((START_TIMEOUT * 2))); do
    sleep 0.5
    from=$((base + 1))                               # 守护进程可能在启动时轮转了日志，行数变少则从头查找
    [ "$(wc -l 2>/dev/null <"$LOG_FILE" || echo 0)" -lt "$base" ] && from=1
    fresh="$(tail -n +"$from" "$LOG_FILE" 2>/dev/null || true)"
    if printf '%s\n' "$fresh" | grep -q '中间代理服务器已启动'; then
      gpid="$(guard_pid)"
      log "node-ips 已启动（PID $(node_pid || echo '?')），守护进程 PID ${gpid:-?}"
      return 0
    fi
    if printf '%s\n' "$fresh" | grep -q 'node-ips 已退出'; then return 1; fi   # 启动失败，守护进程会按间隔重试
    guard_pid >/dev/null || { log "守护进程已消失"; return 1; }
  done
  return 1
}
show_log_tail() { log "最近日志（$LOG_FILE）："; tail -n 15 "$LOG_FILE" 2>/dev/null | sed 's/^/    /'; }

# ------------------------------ 对外动作 ------------------------------
do_start() {
  [ -f "$APP_DIR/index.js" ] || die "未找到 $APP_DIR/index.js，请把 startup.sh 放在 node-ips 项目目录中运行"
  [ "$(id -u)" = 0 ] || warn "当前不是 root：监听 1024 以下端口（如 443）或读取 /etc/ssl/cloudflare 下的私钥可能失败，建议用 sudo 运行"
  mkdir -p "$RUN_DIR" 2>/dev/null || die "无法创建运行目录 $RUN_DIR"
  [ -d "$APP_DIR/node_modules/ws" ] || die "尚未安装依赖，请先在项目目录执行：npm install"
  resolve_node || die "未找到 node 可执行文件，请先安装 Node.js（>= 24），或在脚本顶部设置 NODE_BIN"
  printf '%s' "$NODE_BIN" >"$NODE_BIN_FILE"

  local gpid base rc=0 pid
  if gpid="$(guard_pid)"; then
    log "守护进程已在运行（PID $gpid），无需重复启动"
    sweep_orphan_guards                         # 清理之前守护进程被 kill -9 时遗留的子进程
  else
    rm -f "$GUARD_PID_FILE" "$NODE_PID_FILE"
    sweep_orphan_guards                        # 没有守护进程，却还有同命令行的子进程在，一并清理
    # 没有守护进程却有 node-ips 在跑（守护进程被 kill -9 后留下的孤儿，或手动 npm start 的实例）：
    # 直接再启动会端口冲突，先停掉再由守护进程重新启动，保证始终只有一个实例
    for pid in $(find_stray_node_pids ""); do
      log "发现不是由守护进程管理的 node-ips 进程（PID $pid），先停止再由守护进程重新启动"
      stop_node "$pid"
    done
    base="$(wc -l 2>/dev/null <"$LOG_FILE" || echo 0)"
    log "使用 Node.js $("$NODE_BIN" --version 2>/dev/null || echo '?')（$NODE_BIN），正在启动 node-ips ..."
    spawn_guard
    if ! wait_started "$base"; then
      log "node-ips 未能成功启动"
      show_log_tail
      log "守护进程仍在运行，会按间隔自动重试；修复配置后可重新运行本脚本或执行 status 查看状态"
      return 1
    fi
  fi
  install_autostart || rc=1
  return "$rc"
}

do_close() {  # $1=restore 时只停止进程、不输出“仍保留开机自启”的提示
  local gpid pid i
  if gpid="$(guard_pid)"; then
    kill "$gpid" 2>/dev/null
    for i in 1 2 3 4 5 6 7 8 9 10; do guard_pid >/dev/null || break; sleep 0.5; done
    if guard_pid >/dev/null; then kill -9 "$gpid" 2>/dev/null; log "守护进程未响应 TERM 信号，已强制结束"; fi
  fi
  sweep_orphan_guards                          # 守护进程已停止：结束所有遗留的子进程
  pid="$(cat "$NODE_PID_FILE" 2>/dev/null || true)"
  is_node_pid "$pid" && stop_node "$pid"            # 守护进程异常退出时的兜底
  for pid in $(find_stray_node_pids "$pid"); do     # 手动 npm start 等方式启动的实例
    log "发现不是由守护进程管理的 node-ips 进程（PID $pid），正在停止"
    stop_node "$pid"
  done
  rm -f "$GUARD_PID_FILE" "$NODE_PID_FILE" "$RESTARTS_FILE"
  case "${1:-close}" in
    quiet) ;;                                  # restart 等内部调用：不输出
    restore) log "node-ips 已关闭，守护已停止" ;;
    *)  if [ -n "$(cron_lines_with_tag 2>/dev/null)" ]; then
          log "node-ips 已关闭，守护已停止。开机自启仍保留，VPS 重启后会再次自动启动；如需彻底撤销请执行：./startup.sh restore"
        else
          log "node-ips 已关闭，守护已停止"
        fi ;;
  esac
}

do_restore() {
  do_close restore
  remove_autostart
  rm -f "$NODE_BIN_FILE"
  log "已撤销开机自启（crontab 中含 $CRON_TAG 的行已删除）"
  log "已恢复到未安装状态：node-ips 已关闭、守护与开机自启均已撤销（日志保留在 $LOG_FILE，可手动删除 run 目录）"
}

# 读取 .env 中某个键的值（与 loadEnvFile 一致，取最后一次出现的），未设置时返回默认值 $2
env_value() {
  local v=""
  if [ -f "$ENV_FILE" ]; then
    v="$(grep -E "^$1[[:space:]]*=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d "\"'\r" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  fi
  printf '%s' "${v:-$2}"
}

do_status() {
  local gpid npid ports line running=0 like
  say "node-ips 状态   $(date '+%Y-%m-%d %H:%M:%S')"
  say "项目目录 : $APP_DIR"
  if gpid="$(guard_pid)"; then
    say "守护进程 : 运行中（PID $gpid$(uptime_of "$gpid")）"
  else
    say "守护进程 : 未运行"
    gpid=""
  fi
  like="$(find_orphan_guard_pids | wc -l)"
  if [ "$like" -gt 0 ]; then
    say "           注意：发现 $like 个遗留的守护子进程（守护进程曾被异常终止），执行 ./$SCRIPT_NAME close 可清理"
  fi
  if [ "$HEALTH_CHECK_INTERVAL" -gt 0 ]; then
    say "健康检查 : 每 ${HEALTH_CHECK_INTERVAL} 秒一次（本机请求无响应且复查仍失败时自动重启，可修改 HEALTH_CHECK_INTERVAL）"
  else
    say "健康检查 : 已关闭（HEALTH_CHECK_INTERVAL=0）"
  fi
  if npid="$(node_pid)"; then
    running=1
    say "node-ips  : 运行中（PID $npid$(uptime_of "$npid")）"
    if [ -s "$RESTARTS_FILE" ]; then say "累计重启 : $(cat "$RESTARTS_FILE" 2>/dev/null || echo 0) 次"; fi
    if command -v ss >/dev/null 2>&1; then
      ports="$(ss -ltnp 2>/dev/null | grep -F -- "pid=$npid," | awk '{print $4}' | sort -u | tr '\n' ' ')"
      [ -n "$ports" ] && say "监听地址 : $ports"
    fi
    say "HTTPS    : $(case "$(env_value TLS_ENABLE false | tr 'A-Z' 'a-z')" in true|1|yes|on) echo '已启用';; *) echo '未启用';; esac)（TLS_ENABLE=$(env_value TLS_ENABLE false)）"
    say "配置端口 : $(env_value PORT 3000)"
  else
    say "node-ips  : 未运行"
    [ -s "$RESTARTS_FILE" ] 2>/dev/null && say "累计重启 : $(cat "$RESTARTS_FILE" 2>/dev/null) 次（守护进程在等待重启）"
  fi
  if command -v crontab >/dev/null 2>&1; then
    line="$(cron_lines_with_tag)"
    if [ -n "$line" ]; then
      say "开机自启 : 已启用（延迟 ${BOOT_DELAY} 秒，可修改脚本顶部的 BOOT_DELAY）"
      say "           $line"
    else
      say "开机自启 : 未启用"
    fi
  else
    say "开机自启 : 未启用（系统没有 crontab 命令）"
  fi
  if [ -f "$LOG_FILE" ]; then
    say "日志文件 : $LOG_FILE（最近 10 行）"
    tail -n 10 "$LOG_FILE" | sed 's/^/    /'
  else
    say "日志文件 : 暂无（$LOG_FILE）"
  fi
  return $((1 - running))
}

usage() {
  cat <<EOF
用法：$SCRIPT_NAME [命令]

  （无参数）/ start   启动 node-ips 并守护（退出自动重启），同时设置开机自启
  status              查看当前状态（守护进程 / node-ips / 开机自启 / 最近日志）
  close               关闭 node-ips（停止进程与守护；开机自启仍保留）
  restart             重启 node-ips（修改 .env 后使用）
  restore             关闭 node-ips，并撤销守护与开机自启（恢复到未安装状态）

开机自启的延迟秒数等配置可直接修改脚本顶部的 BOOT_DELAY 等变量。
EOF
}

# ------------------------------ 入口 ------------------------------
case "${1:-start}" in
  start)    do_start ;;
  restart)  do_close quiet; do_start ;;
  status)   do_status ;;
  close)    do_close close ;;
  restore)  do_restore ;;
  boot)     # 由 crontab @reboot 调用：延迟 BOOT_DELAY 秒后再启动
            log "开机自启：延迟 ${BOOT_DELAY} 秒后启动 node-ips"
            sleep "$BOOT_DELAY"
            do_start ;;
  supervise) do_supervise ;;
  help|-h|--help) usage ;;
  *) usage; exit 1 ;;
esac
