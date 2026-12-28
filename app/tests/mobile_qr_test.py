#!/usr/bin/env python3
"""Test mobile QR encoding. Add --decode with zxing-cpp and Pillow for an independent scan."""
import argparse
import hashlib
import os
from pathlib import Path
import shlex
import subprocess
import tempfile


def decode(matrix, side, url):
    import zxingcpp
    from PIL import Image, ImageOps

    pixels = bytes(0 if bit else 255 for bit in matrix)
    raw = Image.frombytes("L", (side, side), pixels)
    padded = ImageOps.expand(raw, border=4, fill=255)
    width = padded.width * 4
    image = padded.resize((width, width), Image.Resampling.NEAREST)
    code = zxingcpp.read_barcode(image)
    assert code and code.bytes == url.encode("ascii"), "QR scan did not return the pairing URL"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--decode", action="store_true")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    nonce = "5zVo2M2jSo5aG2Qyp5kbaUx7zCQ_52-l"
    dns = "https://community.roomcircuit.example/#pair=" + nonce
    ip = "https://192.0.2.80/#pair=" + nonce
    longest = "https://" + "a" * 50 + "." + "b" * 46 + ".example/#pair=" + nonce
    # SHA-256 of row-major 0/1 bytes from Python qrcode 8.2 in byte mode,
    # correction M, no border and masks 2, 3 and 4 respectively.
    vectors = [
        (dns, 37, "00c36f4e07ff8cfd66ba43ae0c5c025ced9e846388c234059fb02e5833c8fe8f"),
        (ip, 33, "c274205b417482ebd8352d686577891ca1ab72b76775980e997963aa00d20bf1"),
        (longest, 49, "97f3af1a0dffaf5914ad5273da439c9d157d639e1a019aa986a5e3a199de664f"),
    ]
    with tempfile.TemporaryDirectory(prefix="roomcircuit-mobile-qr-") as work:
        executable = Path(work) / "test"
        subprocess.run(shlex.split(os.environ.get("CC", "cc")) + [
            "-std=c11", "-Wall", "-Wextra", "-Werror", "-Iapp/source",
            "app/tests/mobile_qr_test.c", "app/source/mobile_qr.c", "-o", str(executable),
        ], cwd=root, check=True, timeout=30)
        subprocess.run([str(executable)], check=True, timeout=10)
        for url, side, digest in vectors:
            matrix = subprocess.check_output([str(executable), url], timeout=10)
            assert len(matrix) == side * side
            assert hashlib.sha256(matrix).hexdigest() == digest
            if args.decode:
                decode(matrix, side, url)
    print("Mobile QR lengths 1–152 and three reference matrices passed" +
          (" including ZXing scans" if args.decode else ""))


if __name__ == "__main__":
    main()
