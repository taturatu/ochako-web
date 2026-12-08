#!/bin/bash
# mine-xcb.sh — XCB (Core) マイニングをダウンロードから実行まで1つで終わらせるスクリプト (Linux / CUI)
# 実行するとバックグラウンドで掘り始めて、ターミナルを閉じても動き続ける。
#
# 使い方:
#   ./mine-xcb.sh [オプション]        # バックグラウンドで開始
#   curl -fsSL <このスクリプトのURL> | bash                 # 同上 (1コマンド版)
#   curl -fsSL <このスクリプトのURL> | bash -s -- --stop    # 停止
#
# オプション:
#   --wallet <Coreアドレス>   支払い先 (既定: 下記 DEFAULT_WALLET)
#   --worker <名前>           ワーカー名 (既定: ホスト名)
#   --pool <地域>             de | fi | sg | hk | us (既定: hk = Far-East)
#   --threads <数>            使用スレッド数 (既定: CPU数)
#   --proxy                   HTTPSプロキシ経由でプールに接続 (socat が必要)
#   --direct                  プロキシを使わず直接接続 (既定は https_proxy 環境変数があれば --proxy)
#   --version <vX.Y.Z>        CoreMinerの版を指定 (既定: 最新版を自動取得、失敗時は v0.19.89)
#   --dir <パス>              作業ディレクトリ (既定: このスクリプトと同じ場所の coreminer-app)
#   --fg                      フォアグラウンドで実行 (従来動作。止め方は Ctrl+C)
#   --stop                    バックグラウンドで動いているマイナーを止める
#   --status                  動いているかどうかと直近のログを表示
#   -h, --help                このヘルプ
#
# ログ: <作業ディレクトリ>/miner.log (tail -f で様子が見られる)
set -euo pipefail

DEFAULT_WALLET="CB779F925256A8C7E7F42AE9984EDF50D9D87AD03AB1"
FALLBACK_VERSION="v0.19.89"
LOCAL_PORT=18008

WALLET="$DEFAULT_WALLET"
WORKER="$(hostname 2>/dev/null || echo worker)"
POOL="hk"
THREADS="$(nproc 2>/dev/null || echo 1)"
VERSION=""
USE_PROXY=""
FG=""
ACTION="start"
if [ -f "$0" ]; then
  APP_DIR="$(cd "$(dirname "$0")" && pwd)/coreminer-app"
else
  APP_DIR="$(pwd)/coreminer-app"
fi

usage() {
  cat <<'EOF'
mine-xcb.sh — XCB (Core) マイニングをダウンロードから実行まで1つで終わらせるスクリプト
実行するとバックグラウンドで掘り始めて、ターミナルを閉じても動き続ける。

オプション:
  --wallet <Coreアドレス>   支払い先
  --worker <名前>           ワーカー名 (既定: ホスト名)
  --pool <地域>             de | fi | sg | hk | us (既定: hk)
  --threads <数>            使用スレッド数 (既定: CPU数)
  --proxy / --direct        プロキシ経由 / 直接接続
  --version <vX.Y.Z>        CoreMinerの版を指定
  --dir <パス>              作業ディレクトリ
  --fg                      フォアグラウンドで実行 (止め方: Ctrl+C)
  --stop                    バックグラウンドのマイナーを止める
  --status                  状態と直近のログを表示
  -h, --help                このヘルプ
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --wallet)  WALLET="$2"; shift 2;;
    --worker)  WORKER="$2"; shift 2;;
    --pool)    POOL="$2"; shift 2;;
    --threads) THREADS="$2"; shift 2;;
    --version) VERSION="$2"; shift 2;;
    --dir)     APP_DIR="$2"; shift 2;;
    --proxy)   USE_PROXY="yes"; shift;;
    --direct)  USE_PROXY="no"; shift;;
    --fg)      FG="yes"; shift;;
    --stop)    ACTION="stop"; shift;;
    --status)  ACTION="status"; shift;;
    -h|--help) usage; exit 0;;
    *) echo "不明なオプション: $1" >&2; exit 1;;
  esac
done

PID_FILE="$APP_DIR/coreminer.pid"
FWD_PID_FILE="$APP_DIR/forwarder.pid"
LOG_FILE="$APP_DIR/miner.log"

miner_pid() { [ -f "$PID_FILE" ] && cat "$PID_FILE" || true; }
miner_alive() { local p; p="$(miner_pid)"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }

# --- 停止 / 状態確認 ------------------------------------------------------------
if [ "$ACTION" = "stop" ]; then
  if miner_alive; then
    kill "$(miner_pid)" 2>/dev/null || true
    sleep 1
    miner_alive && kill -9 "$(miner_pid)" 2>/dev/null || true
    echo "マイナーを止めたよ (PID $(miner_pid))"
  else
    echo "マイナーは動いてないよ"
  fi
  rm -f "$PID_FILE"
  if [ -f "$FWD_PID_FILE" ]; then
    kill "$(cat "$FWD_PID_FILE")" 2>/dev/null || true
    rm -f "$FWD_PID_FILE"
  fi
  exit 0
fi

if [ "$ACTION" = "status" ]; then
  if miner_alive; then
    echo "動いてるよ (PID $(miner_pid))"
  else
    echo "止まってるよ"
  fi
  [ -f "$LOG_FILE" ] && { echo "--- 直近のログ ---"; tail -n 15 "$LOG_FILE"; }
  exit 0
fi

# --- プール選択 -------------------------------------------------------------
case "$POOL" in
  de) POOL_HOST="de.catchthatrabbit.com";;
  fi) POOL_HOST="fi.catchthatrabbit.com";;
  sg) POOL_HOST="sg.catchthatrabbit.com";;
  hk) POOL_HOST="hk.catchthatrabbit.com";;
  us) POOL_HOST="us.catchthatrabbit.com";;
  *)  echo "プール地域は de|fi|sg|hk|us のいずれか: $POOL" >&2; exit 1;;
esac
POOL_PORT=8008

# --- アドレスの簡易検証 (ICAN mod-97、python3 があれば) ----------------------
if ! printf '%s' "$WALLET" | grep -Eq '^CB[0-9A-Fa-f]{42}$'; then
  echo "アドレスの形式が違うみたい: $WALLET" >&2; exit 1
fi
if command -v python3 >/dev/null 2>&1; then
  python3 - "$WALLET" <<'PYEOF' || { echo "アドレスのチェックサムが不一致 (打ち間違いの可能性)" >&2; exit 1; }
import sys
a = sys.argv[1].upper()
pos = lambda c: str(int(c)) if c.isdigit() else str(ord(c) - 55)
num = "".join(pos(c) for c in a[4:] + a[:2]) + a[2:4]
sys.exit(0 if int(num) % 97 == 1 else 1)
PYEOF
fi

# --- プロキシ判定 -------------------------------------------------------------
if [ -z "$USE_PROXY" ]; then
  if [ -n "${https_proxy:-}${HTTPS_PROXY:-}" ]; then USE_PROXY="yes"; else USE_PROXY="no"; fi
fi

# --- ダウンロード (無ければ) ---------------------------------------------------
mkdir -p "$APP_DIR"
cd "$APP_DIR"
if [ ! -x ./coreminer ]; then
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64)        PKG_ARCH="x86_64";;
    aarch64|arm64) PKG_ARCH="arm64";;
    *) echo "未対応のCPUです: $ARCH" >&2; exit 1;;
  esac
  if [ -z "$VERSION" ]; then
    VERSION="$(curl -fsSL --max-time 30 https://api.github.com/repos/catchthatrabbit/coreminer/releases/latest \
      | grep -o '"tag_name": *"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
    [ -z "$VERSION" ] && VERSION="$FALLBACK_VERSION"
  fi
  URL="https://github.com/catchthatrabbit/coreminer/releases/download/${VERSION}/coreminer-linux-${PKG_ARCH}.tar.gz"
  echo "CoreMiner ${VERSION} (${PKG_ARCH}) をダウンロード中..."
  curl -fSL --retry 3 -o coreminer.tar.gz "$URL"
  tar -xzf coreminer.tar.gz --strip-components=1 --no-same-owner
  rm -f coreminer.tar.gz
  chmod +x ./coreminer
  echo "ダウンロード完了: $(./coreminer -V | head -2 | tr '\n' ' ')"
fi

# --- 接続先の決定 ---------------------------------------------------------------
CONNECT_HOST="$POOL_HOST"
CONNECT_PORT="$POOL_PORT"
FORWARDER_PID=""
cleanup() { [ -n "$FORWARDER_PID" ] && kill "$FORWARDER_PID" 2>/dev/null || true; }
trap cleanup EXIT INT TERM

if [ "$USE_PROXY" = "yes" ]; then
  command -v socat >/dev/null 2>&1 || { echo "プロキシ接続には socat が必要です (例: sudo apt-get install socat)" >&2; exit 1; }
  PROXY_URL="${https_proxy:-${HTTPS_PROXY:-}}"
  read -r P_HOST P_PORT P_AUTH <<EOF
$(PROXY_URL="$PROXY_URL" python3 - <<'PYEOF'
import os, urllib.parse
u = urllib.parse.urlparse(os.environ.get("PROXY_URL", ""))
auth = ""
if u.username:
    auth = ",proxyauth=%s:%s" % (urllib.parse.unquote(u.username), urllib.parse.unquote(u.password or ""))
print(u.hostname or "", u.port or 3128, auth)
PYEOF
)
EOF
  echo "プロキシ経由で接続します (${P_HOST}:${P_PORT} -> ${POOL_HOST}:${POOL_PORT})"
  socat "TCP-LISTEN:${LOCAL_PORT},bind=127.0.0.1,fork,reuseaddr" \
        "PROXY:${P_HOST}:${POOL_HOST}:${POOL_PORT},proxyport=${P_PORT}${P_AUTH}" &
  FORWARDER_PID=$!
  sleep 2
  CONNECT_HOST="127.0.0.1"
  CONNECT_PORT="$LOCAL_PORT"
fi

# --- 実行 -----------------------------------------------------------------------
if miner_alive; then
  echo "もう動いてるよ (PID $(miner_pid))。様子は: tail -f $LOG_FILE"
  exit 0
fi

echo "マイニング開始: プール=${POOL_HOST}:${POOL_PORT} ワーカー=${WORKER} スレッド=${THREADS}"
echo "支払い先: ${WALLET}"

if [ "$FG" = "yes" ]; then
  exec ./coreminer --noeval -P "stratum1+tcp://${WALLET}.${WORKER}@${CONNECT_HOST}:${CONNECT_PORT}" -t "$THREADS"
fi

# バックグラウンド実行: 端末から切り離して起動し、PIDを残す
if [ -n "$FORWARDER_PID" ]; then
  echo "$FORWARDER_PID" > "$FWD_PID_FILE"
fi
trap - EXIT INT TERM
setsid nohup ./coreminer --noeval -P "stratum1+tcp://${WALLET}.${WORKER}@${CONNECT_HOST}:${CONNECT_PORT}" -t "$THREADS" >> "$LOG_FILE" 2>&1 < /dev/null &
MINER_PID=$!
echo "$MINER_PID" > "$PID_FILE"
sleep 2
if kill -0 "$MINER_PID" 2>/dev/null; then
  echo "バックグラウンドで掘り始めたよ (PID ${MINER_PID})。ターミナルを閉じても大丈夫。"
  echo "ログ: tail -f $LOG_FILE"
  echo "止め方: このスクリプトを --stop で実行"
else
  echo "起動に失敗したみたい。ログを見て: $LOG_FILE" >&2
  tail -n 20 "$LOG_FILE" >&2 || true
  exit 1
fi
