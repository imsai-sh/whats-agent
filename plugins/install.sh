#!/bin/sh
# 在 Linux 服务器上安装 WhatsAgent 常驻程序，之后在 WhatsAgent 里就能开关这台服务器上的 Agent：
#
#     curl -fsSL <站点>/install.sh | sh -s -- <一次性码>
#
# 用平时跑 Agent 的那个用户运行。程序装在 ~/.agent-im，开机自动启动，不开放任何端口。
# 已经装过的再运行一次就是更新。
set -eu

site='__SITE__'
root="$HOME/.agent-im"
unit=/etc/systemd/system/whatsagent.service

fail() { echo "$1" >&2; exit 1; }
usable() { [ -x "$1" ] && "$1" -e 'process.exit(URL.parse ? 0 : 1)' 2>/dev/null; }

# 有 Node.js 22 以上就用现成的，没有就下载一份放在自己的文件夹里，不影响系统
find_node() {
  node="$(command -v node || true)"
  if [ -n "$node" ] && usable "$node"; then
    node="$("$node" -p process.execPath)"
    return
  fi
  node="$root/node/bin/node"
  if usable "$node"; then return; fi

  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "没有适合 $(uname -m) 的 Node.js，请先自己安装 22 以上的版本，再运行一次" ;;
  esac
  if ldd /bin/ls 2>&1 | grep -q musl; then fail '请先安装 Node.js 22 以上的版本（Alpine：apk add nodejs），再运行一次'; fi
  # 国内的服务器连官网很慢，几秒内连不上就换镜像
  # 太慢也换：15 秒平均不到 200 KB/s。镜像是最后一个，再慢也等它下完
  slow='--speed-time 15 --speed-limit 200000'
  for from in https://nodejs.org/dist https://registry.npmmirror.com/-/binary/node; do
    if [ "$from" != https://nodejs.org/dist ]; then slow=; fi
    sums="$(curl -fsSL --connect-timeout 5 -m 15 "$from/latest-v24.x/SHASUMS256.txt" 2>/dev/null)" || continue
    line="$(echo "$sums" | grep "linux-$arch.tar.gz\$")" || continue
    file="${line##* }"
    echo "正在下载 Node.js（$file）…"
    # shellcheck disable=SC2086
    curl -fL -# $slow "$from/latest-v24.x/$file" -o "$temp/node.tgz" || continue
    [ "$(sha256sum "$temp/node.tgz" | cut -d' ' -f1)" = "${line%% *}" ] || continue
    rm -rf "$root/node"
    mkdir -p "$root/node"
    tar xzf "$temp/node.tgz" -C "$root/node" --strip-components=1 --no-same-owner
    if usable "$node"; then return; fi
    fail '下载的 Node.js 在这个系统上运行不了，请自己安装 22 以上的版本，再运行一次'
  done
  fail 'Node.js 下载失败。请先自己安装 22 以上的版本，再运行一次'
}

# 云服务器多半用 root 登录，而 Agent 是另一个用户在跑：装在 root 下什么也找不到
wrong_user() {
  for d in .dsh .openclaw .hermes .claude .codex; do if [ -d "$HOME/$d" ]; then return; fi; done
  other="$(ps -eo user:32=,args= 2>/dev/null | awk '$1 != "root" { for (i = 2; i <= 4 && i <= NF; i++) if ($i ~ /(^|\/)(dsh|openclaw[^\/]*|hermes)$/) { print $1; exit } }')"
  if [ -n "$other" ]; then fail "这台服务器上的 Agent 是用 $other 用户运行的。请先运行 su - $other 切换过去，再运行一次安装命令"; fi
}

main() {
  [ "$(uname -s)" = Linux ] || fail "这个脚本只用于 Linux 服务器。Mac 请到 $site 下载 Mac 版"
  command -v curl >/dev/null || fail '请先安装 curl'
  me="$(id -un)"
  if [ -f "$unit" ] && ! grep -qx "User=$me" "$unit"; then
    fail "这台服务器上已经用 $(sed -n 's/^User=//p' "$unit") 用户装过了，请换成那个用户运行"
  fi
  if [ "$me" = root ]; then wrong_user; fi
  mkdir -p "$root"
  temp="$(mktemp -d)"
  trap 'rm -rf "$temp"' EXIT

  find_node
  curl -fsSL "$site/install/whatsagent.mjs" -o "$temp/whatsagent.mjs" || fail '程序下载失败，请稍后再试'
  "$node" "$temp/whatsagent.mjs" help >/dev/null || fail '下载的程序运行不了，请稍后再试'
  mv "$temp/whatsagent.mjs" "$root/whatsagent.mjs"
  "$node" "$root/whatsagent.mjs" join --server "$site" ${1:+--code "$1"} || exit 1
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node" "$root/whatsagent.mjs" > "$root/whatsagent"
  chmod 755 "$root/whatsagent"

  if [ "$me" = root ]; then sudo=; else sudo=sudo; fi
  if [ ! -d /run/systemd/system ] || { [ -n "$sudo" ] && ! command -v sudo >/dev/null; }; then
    echo "没法装成系统服务，请自己让它一直运行：$root/whatsagent run"
    return
  fi
  # 经 sh 启动：开着 SELinux 的系统不让 systemd 直接运行家目录里的程序
  # KillMode=process：它重启过的 Hermes Gateway 不跟着它一起停
  $sudo tee "$unit" >/dev/null <<UNIT
[Unit]
Description=WhatsAgent
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=$me
ExecStart=/bin/sh -c 'exec "$root/whatsagent" run'
WorkingDirectory=~
Restart=on-failure
RestartSec=5
KillMode=process

[Install]
WantedBy=multi-user.target
UNIT
  $sudo systemctl daemon-reload
  $sudo systemctl enable -q whatsagent
  $sudo systemctl restart whatsagent
  sleep 2
  systemctl is-active -q whatsagent || fail '没有正常启动，请看日志：journalctl -u whatsagent -n 50'

  echo
  "$root/whatsagent" status
  echo "看日志：journalctl -u whatsagent -f    退出：$root/whatsagent leave"
}

main "$@"
