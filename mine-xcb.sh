#!/bin/bash
# mine-xcb.sh — XCB (Core) マイニングをダウンロードから実行まで1つで終わらせるスクリプト (Linux / CUI)
#
# 使い方:
#   ./mine-xcb.sh [オプション]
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
#   -h, --help                このヘルプ
#
# 例:
#   ./mine-xcb.sh                                  # 既定設定で開始
#   ./mine-xcb.sh --wallet CBxxxx... --threads 4   # アドレスとスレッド数を指定
#   ./mine-xcb.sh --pool sg --worker rig1          # ASEANプール、ワーカー名 rig1
#
# 止め方: Ctrl+C (フォアグラウンドで動く。常駐させたい場合は nohup / systemd 等で)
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
APP_DIR="$(cd "$(dirname "$0")" && pwd)/coreminer-app"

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
    -h|--help) sed -n '2,30p' "$0"; exit 0;;
    *) echo "不明なオプション: $1" >&2; exit 1;;
  esac
done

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
echo "マイニング開始: プール=${POOL_HOST}:${POOL_PORT} ワーカー=${WORKER} スレッド=${THREADS}"
echo "支払い先: ${WALLET}"
exec ./coreminer --noeval -P "stratum1+tcp://${WALLET}.${WORKER}@${CONNECT_HOST}:${CONNECT_PORT}" -t "$THREADS"
