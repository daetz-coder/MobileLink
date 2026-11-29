#!/bin/bash
# Serve only inside the tailnet. The bridge on the Mac remains loopback-only.
set -euo pipefail
action=${1:-enable}
cli=$(command -v tailscale || true)
if [[ -z "$cli" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  cli=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi
[[ -n "$cli" ]] || { echo '请先安装 Tailscale。' >&2; exit 1; }
ts=("$cli")
private_socket="$HOME/.mobilecodex/tailscale/socket"
if [[ -S "$private_socket" ]]; then ts+=("--socket=$private_socket"); fi
case "$action" in
 status) exec "${ts[@]}" serve status ;;
 connect)
   # Configure only our own userspace node. A system node keeps the owner's DNS and routing choices.
   if [[ -S "$private_socket" ]]; then
     "${ts[@]}" up --accept-dns=false --accept-routes=false --hostname=mobilecodex-mac
   fi ;;
 enable) ;;
 *) echo 'Usage: serve-private.sh [connect|enable|status]' >&2; exit 2 ;;
esac
dns=$("${ts[@]}" status --json | python3 -c '
import json, sys
d = json.load(sys.stdin)
if d.get("BackendState") != "Running": sys.exit("请先将 Mac 登录到 Tailscale。")
name = d["Self"]["DNSName"].rstrip(".")
if not name: sys.exit("请在 Tailscale 管理台启用 MagicDNS。")
print(name)
')
origin="https://$dns:8443"
target=http://127.0.0.1:3773
# Preserve unrelated services and reject a public Funnel on our own endpoint.
state=$("${ts[@]}" serve status --json | python3 -c '
import json,sys
d=json.load(sys.stdin) or {}
host=sys.argv[1]+":8443"
if (d.get("AllowFunnel") or {}).get(host): sys.exit("8443 已用于公网 Funnel。")
tcp=(d.get("TCP") or {}).get("8443")
web=(d.get("Web") or {}).get(host)
if tcp or web:
    if tcp and tcp.get("HTTPS") and (web or {}).get("Handlers")=={"/":{"Proxy":sys.argv[2]}}: print("ready")
    else: sys.exit("8443 已有其他配置。")
else: print("new")
' "$dns" "$target")
curl -fsS --max-time 4 "$target/.well-known/t3/environment" | python3 -c '
import json, sys
if not json.load(sys.stdin).get("environmentId", "").startswith("mobilecodex-"):
    sys.exit("请先启动本机 MobileCodex 服务。")
'
if [[ "$state" == new ]]; then "${ts[@]}" serve --bg --https=8443 "$target"; fi
echo "手机「私网 HTTPS」地址：$origin"
