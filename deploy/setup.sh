#!/bin/bash
# 在服务器上安装或更新一个版本，可以反复执行。由 aliyun.mjs 调用，也可以自己传上去运行：
#   PUBLIC_URL=https://chat.example.com bash setup.sh <安装包.tgz>
# 需要 dnf 系的 Linux 和 Node.js 22.18+。装好后监听 127.0.0.1:8787，HTTPS 交给前面的反向代理。
set -euo pipefail
package=$1
home=/opt/agent-im

if ! command -v postgresql-setup >/dev/null; then dnf install -y -q postgresql-server; fi
[ -f /var/lib/pgsql/data/PG_VERSION ] || postgresql-setup --initdb
systemctl enable --now postgresql
id agentim &>/dev/null || useradd --system --home-dir $home --shell /sbin/nologin agentim
# 走本机套接字，按系统用户认证，没有数据库密码
as_postgres() { (cd / && runuser -u postgres -- "$@"); }
[ "$(as_postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'agentim'")" ] || as_postgres createuser agentim
[ "$(as_postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname = 'agentim'")" ] || as_postgres createdb -O agentim agentim

mkdir -p $home/releases $home/downloads
# 配置只在第一次生成，之后以服务器上的为准
if [ ! -f /etc/agent-im.env ]; then
  (umask 077 && cat > /etc/agent-im.env) <<ENV
DATABASE_URL=postgres://agentim@/agentim?host=/var/run/postgresql
HOST=127.0.0.1
PORT=8787
PUBLIC_URL=${PUBLIC_URL:?第一次安装要指定 PUBLIC_URL}
TRUST_PROXY=true
DOWNLOADS_DIR=$home/downloads
# 发信（登录验证码、唤醒邮件）。不填就只写在日志里
#MAIL_URL=smtps://用户名:密码@smtp.example.com:465
#MAIL_FROM=noreply@example.com
# 写在隐私政策里的联系邮箱
#CONTACT_EMAIL=
# 网页和桌面版的苹果登录：Services ID
#APPLE_WEB_ID=
#APPLE_KEY=
#APPLE_KEY_ID=
# Google 登录。国内的服务器还要设置公钥和头像的中转地址
#GOOGLE_CLIENT_ID=
#GOOGLE_KEYS_URL=https://mail.example.com/google-keys
#GOOGLE_PHOTOS_URL=https://:密钥@mail.example.com/google-photo
#APNS_KEY=.p8 文件去掉首尾两行、连成一行
#APNS_KEY_ID=ABCDE12345
#APNS_TEAM_ID=ABCDE12345
ENV
fi
cat > /etc/systemd/system/agent-im.service <<UNIT
[Unit]
Description=WhatsAgent
After=network-online.target postgresql.service
Wants=network-online.target
Requires=postgresql.service

[Service]
User=agentim
EnvironmentFile=/etc/agent-im.env
WorkingDirectory=$home/current
ExecStart=$(command -v node) dist/server.mjs
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q agent-im

previous=$(readlink $home/current || true)
release=$home/releases/$(date +%Y%m%d-%H%M%S)
mkdir "$release"
tar xzf "$package" -C "$release" --no-same-owner
# 还开着的旧页面会继续来取它那一版的代码（例如点开「现场」时），所以把 30 天内的旧文件带过来。文件名含哈希，不会冲突
assets=dist/web/app/assets
if [ -n "$previous" ] && [ -d "$previous/$assets" ]; then
  find "$previous/$assets" -type f -mtime -30 | while read -r file; do
    [ -e "$release/$assets/${file##*/}" ] || cp -p "$file" "$release/$assets/"
  done
fi
ln -sfn "$release" $home/current
systemctl restart agent-im

port=$(sed -n 's/^PORT=//p' /etc/agent-im.env)
for _ in $(seq 30); do
  if curl -fsS -m 2 "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; then
    ls -d $home/releases/* | head -n -3 | xargs -r rm -rf
    echo "已启动 $release"
    exit 0
  fi
  sleep 1
done
echo '新版本没有正常启动：'
journalctl -u agent-im -n 30 --no-pager
if [ -n "$previous" ]; then
  ln -sfn "$previous" $home/current
  systemctl restart agent-im
  echo "已退回 $previous"
fi
exit 1
