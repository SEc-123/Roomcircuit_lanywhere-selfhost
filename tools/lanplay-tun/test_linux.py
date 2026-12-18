#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Run in a disposable Linux container with a TUN device and NET_ADMIN."""
import socket
import struct
import subprocess
import sys
from pathlib import Path
from lanplay_tun import LDN_SCAN, RelayReceiver

CLIENT = "10.13.50.9"
GATEWAY = "10.13.254.254"
DISCOVERY_PORT = 11452
TUN = "rctest0"


def checksum(data):
    if len(data) % 2:
        data += b"\0"
    total = sum(struct.unpack("!" + "H" * (len(data) // 2), data))
    while total >> 16:
        total = (total & 0xffff) + (total >> 16)
    return total ^ 0xffff


def datagram(src, dst, port, payload):
    ip = socket.inet_aton(src) + socket.inet_aton(dst)
    udp = struct.pack("!HHHH", DISCOVERY_PORT, port, 8 + len(payload), 0) + payload
    udp_sum = checksum(ip + struct.pack("!BBH", 0, 17, len(udp)) + udp) or 0xffff
    udp = udp[:6] + struct.pack("!H", udp_sum) + udp[8:]
    hdr = struct.pack("!BBHHHBBH", 0x45, 0, 20 + len(udp), 1, 0, 64, 17, 0) + ip
    return hdr[:10] + struct.pack("!H", checksum(hdr)) + hdr[12:] + udp


def ip(*args):
    subprocess.run(["ip", *args], check=True)


def envelope(packet, outer, ident, stride=1024, order=">", source=None):
    total = (len(packet) + stride - 1) // stride
    for part in range(total):
        chunk = packet[part * stride:(part + 1) * stride]
        yield (bytes([3]) + (source or packet[12:16]) + socket.inet_aton(outer) +
               struct.pack(order + "HBBHH", ident, part, total, len(chunk), stride) + chunk)


def check_fragment_identity():
    # Both stride interpretations are plausible here. A byte-swapped tail
    # length must not be accepted if it contradicts the first fragment.
    packet = datagram("10.13.5.80", CLIENT, 5521, b"m" * 1100)
    first, last = envelope(packet, CLIENT, 0x1234, 0x0405)
    inconsistent = last[:13] + last[13:15][::-1] + last[15:]
    conflict = first[:-1] + bytes([first[-1] ^ 1])
    for pieces in ((first, inconsistent), (inconsistent, first), (first, conflict, last)):
        receiver = RelayReceiver(socket.inet_aton(CLIENT))
        assert all(receiver.receive(part) is None for part in pieces)
    receiver = RelayReceiver(socket.inet_aton(CLIENT))
    assert receiver.receive(first) is None
    assert receiver.receive(first) is None
    assert receiver.receive(last) == packet


check_fragment_identity()
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as relay:
    relay.bind(("127.0.0.1", 0))
    relay.settimeout(3)
    helper = Path(__file__).with_name("lanplay_tun.py")
    proc = subprocess.Popen([sys.executable, str(helper), "--tun", TUN, "--client", CLIENT, "--wifi", "lo",
                             "--relay", f"127.0.0.1:{relay.getsockname()[1]}"])
    try:
        assert relay.recv(16) == b"\0"
        ip("link", "set", TUN, "up")
        ip("address", "add", CLIENT + "/32", "dev", "lo")
        ip("route", "add", "10.13.0.0/16", "dev", TUN, "src", CLIENT)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as client:
            client.bind((CLIENT, 0))
            client.settimeout(3)
            port = client.getsockname()[1]
            client.sendto(LDN_SCAN, ("127.0.0.1", DISCOVERY_PORT))
            frame, _ = relay.recvfrom(4096)
            assert frame[17:21] == socket.inet_aton(GATEWAY) and frame[29:] == LDN_SCAN
            client.sendto(b"discover", (GATEWAY, DISCOVERY_PORT))
            frame, bridge = relay.recvfrom(4096)
            assert frame[0] == 1 and frame[13:17] == socket.inet_aton(CLIENT)
            assert frame[17:21] == socket.inet_aton(GATEWAY) and frame[29:] == b"discover"

            # A different virtual client's traffic must never reach this TUN.
            relay.sendto(b"\1" + datagram(GATEWAY, "10.13.50.10", port, b"foreign"), bridge)
            relay.sendto(b"\1" + datagram(GATEWAY, "10.13.255.255", port, b"scan"), bridge)
            assert client.recvfrom(128) == (b"scan", (GATEWAY, DISCOVERY_PORT))
            relay.sendto(b"\1" + datagram("10.13.5.80", CLIENT, port, b"game"), bridge)
            assert client.recvfrom(128) == (b"game", ("10.13.5.80", DISCOVERY_PORT))

            # A room broadcast is carried in a unicast LAN Play envelope.
            # Foreign envelopes, substituted sources and unrelated inner
            # destinations must not be accepted as a side effect.
            peer, other, broadcast = "10.13.5.80", "10.13.50.10", "10.13.255.255"
            wrong = datagram(peer, broadcast, port, b"wrong-peer")
            relay.sendto(next(envelope(wrong, other, 1)), bridge)
            relay.sendto(next(envelope(wrong, CLIENT, 2, source=socket.inet_aton(other))), bridge)
            relay.sendto(next(envelope(datagram(peer, other, port, b"wrong-inner"), CLIENT, 3)), bridge)
            for ident, inner in enumerate((broadcast, "255.255.255.255"), 4):
                for payload in (b"room-only", b"room-only" * 200):
                    packet = datagram(peer, inner, port, payload)
                    for part in reversed(list(envelope(packet, CLIENT, ident))):
                        relay.sendto(part, bridge)
                    assert client.recvfrom(4096) == (payload, (peer, DISCOVERY_PORT))

            # A 257-byte tail has the same length in either byte order.
            # First and last fragments must agree even when the tail arrives first.
            ident = 0x1234
            for order in (">", "<"):
                for stride in (1024, 1200, 0x0405):
                    for reverse in (False, True):
                        payload = b"x" * (stride + 257 - 28)
                        parts = list(envelope(datagram(peer, CLIENT, port, payload), CLIENT, ident, stride, order))
                        for part in reversed(parts) if reverse else parts:
                            relay.sendto(part, bridge)
                        assert client.recv(4096) == payload, (order, stride, reverse)
                        ident += 1
            print("Linux TUN: directed UDP broadcasts, address checks and out-of-order LAN Play tails passed")
            large = (b"match-data" * 6600)[:65507]
            fragmented = datagram("10.13.5.80", CLIENT, port, large)
            chunk = 1200
            parts = (len(fragmented) + chunk - 1) // chunk
            for part in reversed(range(parts)):
                body = fragmented[part * chunk:(part + 1) * chunk]
                fragment = (b"\x03" + fragmented[12:20] +
                            struct.pack("<HBBHH", 11, part, parts, len(body), chunk) + body)
                relay.sendto(fragment, bridge)
            assert client.recv(65507) == large
            client.sendto(b"game-reply", ("10.13.5.80", DISCOVERY_PORT))
            frame, _ = relay.recvfrom(4096)
            assert frame[17:21] == socket.inet_aton("10.13.5.80") and frame[29:] == b"game-reply"
            print("Linux TUN: client-to-relay discovery, unicast delivery, broadcast conversion and address isolation passed")
    finally:
        proc.terminate()
        proc.wait(timeout=3)
