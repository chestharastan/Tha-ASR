#!/usr/bin/env bash
# Start the test page:   bash web/run.sh          this computer only  (http://localhost:8000)
#                        bash web/run.sh lan      everyone on the same Wi-Fi (also https://<ip>:8443 for the microphone)
#                        bash web/run.sh stop
#                        PORT=8100 bash web/run.sh     another port, if 8000 is taken (TLS_PORT for the https one)
# On a Wi-Fi the port must also be open in the firewall (firewalld "public" zone blocks it by default):
#   sudo firewall-cmd --add-port=8000/tcp --add-port=8443/tcp        (until the next reboot/reload)
# On a Mac: the first "lan" start makes macOS ask "Do you want python to accept incoming network connections?": Allow.
cd "$(dirname "$0")/.." || exit 1
mkdir -p logs
if [ "$1" = "stop" ]; then
  [ -f logs/web.pid ] && kill "$(cat logs/web.pid)" 2>/dev/null && echo "stopped" || echo "not running"
  rm -f logs/web.pid; exit 0
fi
if [ -f logs/web.pid ] && kill -0 "$(cat logs/web.pid)" 2>/dev/null; then
  echo "already running (bash web/run.sh stop first to switch between local and lan)"; exit 0
fi
MODE=""; [ "$1" = "lan" ] && MODE="--lan"
DETACH=""; command -v setsid >/dev/null 2>&1 && DETACH="setsid"  # macOS has no setsid; nohup alone is enough there
$DETACH nohup .venv/bin/python -m web.serve $MODE --port "${PORT:-8000}" --tls-port "${TLS_PORT:-8443}" > logs/web.log 2>&1 < /dev/null &
echo $! > logs/web.pid
echo "starting (log: logs/web.log; a model loads only when you use it and is freed after 2 min idle: MODEL_IDLE_MINUTES)"
sleep 3
grep -E '^(open|Wi-Fi):' logs/web.log
