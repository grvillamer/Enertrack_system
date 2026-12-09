#!/bin/sh
set -eu

if ! command -v systemctl >/dev/null 2>&1; then
  echo "systemd is required. Use this installer on Linux or Raspberry Pi OS." >&2
  exit 1
fi

PROJECT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
NODE_BIN=$(command -v node)
SERVICE_USER=$(id -un)
SERVICE_FILE=/etc/systemd/system/shelly-energy-gateway.service

if [ ! -f "$PROJECT_DIR/.env.local" ]; then
  echo "Create and verify $PROJECT_DIR/.env.local before installing the service." >&2
  exit 1
fi

sudo tee "$SERVICE_FILE" >/dev/null <<EOF
[Unit]
Description=Shelly Pro 3EM Energy Recording Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$PROJECT_DIR
ExecStart=$NODE_BIN $PROJECT_DIR/gateway/server.mjs
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now shelly-energy-gateway.service
sudo systemctl --no-pager status shelly-energy-gateway.service
