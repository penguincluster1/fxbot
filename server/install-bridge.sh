#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/home/fxbot/app}"
SERVICE_FILE="$APP_DIR/server/fxbot-bridge.service"

if [[ ! -f "$APP_DIR/server/bridge.py" || ! -f "$SERVICE_FILE" ]]; then
  echo "FXBot source not found under $APP_DIR. Clone/update the repository first." >&2
  exit 1
fi

sudo install -o root -g root -m 0644 "$SERVICE_FILE" /etc/systemd/system/fxbot-bridge.service
sudo install -d -o fxbot -g fxbot -m 0750 /home/fxbot/data
sudo systemctl daemon-reload
sudo systemctl enable --now fxbot-bridge
sudo systemctl --no-pager --full status fxbot-bridge
curl --fail --silent http://127.0.0.1:8788/health
echo
