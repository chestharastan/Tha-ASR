"""This computer's IPv4 addresses on Linux (`ip`) and macOS (`ifconfig`), with a socket fallback for anything else."""
import re
import socket
import subprocess


def _output(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError):  # command missing (e.g. no `ip` on a Mac) or hung
        return ""


def ipv4_addresses():
    """Every IPv4 address of this computer except 127.x (the Wi-Fi / LAN addresses other computers can reach)."""
    for cmd in (["ip", "-4", "-o", "addr", "show"], ["ifconfig"]):
        found = [a for a in re.findall(r"inet (\d+\.\d+\.\d+\.\d+)", _output(cmd)) if not a.startswith("127.")]
        if found:
            return found
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # UDP: nothing is sent, the OS only picks the interface it would use
        ip = s.getsockname()[0]
    except OSError:
        return []
    finally:
        s.close()
    return [] if ip.startswith("127.") else [ip]
