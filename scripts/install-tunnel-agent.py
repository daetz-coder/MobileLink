"""Run a MobileCodex tunnel at Mac login under the current user."""
import argparse
import os
import plistlib
import shutil
import subprocess
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("service", choices=["frpc", "tailscaled"])
parser.add_argument("--https-proxy", help="Existing local HTTP proxy for the Tailscale control connection")
args = parser.parse_args()
service = args.service
base = Path.home() / ".mobilecodex"
label = f"com.mobilecodex.{service}"
domain = f"gui/{os.getuid()}"
os.umask(0o077)
binary = shutil.which(service)
if not binary:
    parser.error(f"Install {service} before starting the service")
if service == "frpc":
    cwd = base / "frp/client"
    subprocess.run([binary, "verify", "-c", "frpc.toml"], cwd=cwd, check=True)
    cmd = [binary, "-c", "frpc.toml"]
else:
    cwd = base / "tailscale"
    cwd.mkdir(parents=True, exist_ok=True, mode=0o700)
    cmd = [binary, "--tun=userspace-networking", f"--state={cwd}/state", f"--socket={cwd}/socket"]
plist = Path.home() / "Library/LaunchAgents" / f"{label}.plist"
plist.parent.mkdir(exist_ok=True)
spec = dict(Label=label, RunAtLoad=True, KeepAlive=True, ThrottleInterval=10,
            ProgramArguments=cmd, WorkingDirectory=str(cwd))
if args.https_proxy:
    from urllib.parse import urlsplit
    proxy = urlsplit(args.https_proxy)
    if service != "tailscaled" or proxy.scheme != "http" or proxy.hostname != "127.0.0.1" or not proxy.port or proxy.username or proxy.password or proxy.path or proxy.query or proxy.fragment:
        parser.error("Expected a local HTTP proxy such as http://127.0.0.1:7897")
    spec["EnvironmentVariables"] = {"HTTPS_PROXY": args.https_proxy, "NO_PROXY": "localhost,127.0.0.1,::1"}
if plist.exists() and plistlib.loads(plist.read_bytes()) != spec:
    parser.error(f"Existing LaunchAgent configuration differs: {plist}")
if not plist.exists():
    with plist.open("xb") as f:
        plistlib.dump(spec, f)
if subprocess.run(["launchctl", "print", f"{domain}/{label}"], stdout=subprocess.DEVNULL,
                  stderr=subprocess.DEVNULL).returncode:
    subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)
