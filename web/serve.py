"""Start the test page. HTTP and HTTPS run in one process, so the model is loaded only once.

  python -m web.serve                # this computer only:  http://127.0.0.1:8000
  python -m web.serve --lan          # everyone on the same Wi-Fi: http://<ip>:8000 and https://<ip>:8443

Why HTTPS: a browser only lets a page use the microphone on localhost or https. From another laptop the
plain http address works for files and test clips, but the live microphone needs the https one (self-signed
certificate: the browser warns once, accept it).
"""
import argparse
import asyncio
import contextlib
import signal
import subprocess
from pathlib import Path

import uvicorn

from .netinfo import ipv4_addresses

CERTS = Path(__file__).parent / "certs"


def ensure_cert(ips):
    """A self-signed certificate that names localhost and this computer's current addresses (kept between runs,
    so the browser's one-time 'accept' lasts; made again only when a new address is missing from it)."""
    key, crt = CERTS / "key.pem", CERTS / "cert.pem"
    if crt.exists():
        san = subprocess.run(["openssl", "x509", "-in", str(crt), "-noout", "-ext", "subjectAltName"],
                             capture_output=True, text=True).stdout
        if all(ip in san for ip in ips):
            return str(key), str(crt)
    CERTS.mkdir(exist_ok=True)
    names = ",".join(["DNS:localhost", "IP:127.0.0.1"] + [f"IP:{ip}" for ip in ips])
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(crt),
                    "-days", "825", "-subj", "/CN=khmer-asr-test", "-addext", f"subjectAltName={names}"],
                   check=True, capture_output=True)
    key.chmod(0o600)
    return str(key), str(crt)


class Server(uvicorn.Server):
    @contextlib.contextmanager
    def capture_signals(self):  # two servers in one process: signals are handled once, below
        yield


async def main(args):
    from .server import app
    host = "0.0.0.0" if args.lan else "127.0.0.1"
    servers = [Server(uvicorn.Config(app, host=host, port=args.port, log_level="info"))]
    ips = ipv4_addresses()
    tls = False
    if args.lan:
        try:
            key, crt = ensure_cert(ips)
            servers.append(Server(uvicorn.Config(app, host=host, port=args.tls_port, ssl_keyfile=key, ssl_certfile=crt,
                                                 log_level="info")))
            tls = True
        except (OSError, subprocess.CalledProcessError):  # no openssl, or one too old for -addext (macOS LibreSSL)
            print("HTTPS is off: openssl could not make the certificate (on a Mac: brew install openssl, then put "
                  "$(brew --prefix openssl)/bin first in PATH). Only http works, so the microphone works on this "
                  "computer (localhost) but not from other computers.", flush=True)
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, lambda: [setattr(s, "should_exit", True) for s in servers])
    print(f"open: http://localhost:{args.port}", flush=True)
    if args.lan:
        for ip in ips:
            print(f"Wi-Fi: http://{ip}:{args.port}" + (f"  (microphone needs https://{ip}:{args.tls_port})" if tls else ""),
                  flush=True)
    await asyncio.gather(*(s.serve() for s in servers))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--lan", action="store_true", help="listen on every network interface, not just this computer")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--tls-port", type=int, default=8443)
    asyncio.run(main(ap.parse_args()))
