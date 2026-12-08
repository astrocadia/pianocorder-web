#!/bin/sh
# Serve the app on your home network so your phone can open it.
# Phone and Mac must be on the same Wi-Fi. Stop with Ctrl-C.
cd "$(dirname "$0")"
PORT="${1:-8000}"
IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null)
echo "On your phone, open:  http://${IP:-<this-mac-ip>}:${PORT}/"
exec python3 -m http.server "$PORT" --bind 0.0.0.0
