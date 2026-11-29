"""Prepare the private files for one MobileCodex WSS tunnel. Never overwrite an installation."""
import argparse
import os
from pathlib import Path
import re
import secrets

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("hostname", help="DNS name on the HTTPS certificate of the relay")
parser.add_argument("directory", type=Path)
args = parser.parse_args()
host = args.hostname.lower()
if not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", host) or ".." in host:
    parser.error("Expected a DNS hostname")
os.umask(0o077)
root = args.directory.expanduser().resolve()
root.parent.mkdir(parents=True, exist_ok=True)
root.mkdir(mode=0o700)  # Exclusive, including when the directory already contains credentials.
client = root / "client"
server = root / "server"
client.mkdir()
server.mkdir()

token = secrets.token_urlsafe(40)
common = f'auth.method = "token"\nauth.token = "{token}"\nauth.additionalScopes = ["HeartBeats", "NewWorkConns"]\n'
(server/"frps.toml").write_text(common + '''bindAddr = "127.0.0.1"
bindPort = 37443
proxyBindAddr = "127.0.0.1"
allowPorts = [{ single = 37731 }]
maxPortsPerClient = 1
# NGINX terminates WSS on this host; this listener is loopback-only.
''')
(client/"frpc.toml").write_text(common + f'''serverAddr = "{host}"
serverPort = 443
loginFailExit = false
transport.protocol = "wss"
transport.tls.enable = true
transport.tls.serverName = "{host}"
transport.tls.trustedCaFile = "/etc/ssl/cert.pem"

[[proxies]]
name = "mobilecodex"
type = "tcp"
localIP = "127.0.0.1"
localPort = 3773
remotePort = 37731
''')
print(f"Client: {client}\nServer: {server}")
