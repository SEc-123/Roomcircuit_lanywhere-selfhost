#!/usr/bin/env python3
"""Prepare a standalone directory for x86-64 Linux and CPython 3.11, without pip."""

import argparse
import hashlib
import json
import shutil
import tempfile
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent


def verify(path, expected):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != expected:
        raise ValueError("Checksum mismatch for " + path.name)


def acquire(cache, name, asset, offline):
    path = cache / name
    if not path.exists():
        if offline:
            raise FileNotFoundError(path)
        print("Fetching", name, flush=True)
        with tempfile.TemporaryDirectory(dir=cache) as temp:
            incoming = Path(temp) / name
            with urllib.request.urlopen(asset["url"], timeout=120) as source, incoming.open("wb") as dest:
                shutil.copyfileobj(source, dest)
            verify(incoming, asset["sha256"])
            incoming.replace(path)
    else:
        verify(path, asset["sha256"])
    return path


def unpack(path, runtime):
    if path.suffix == ".whl":
        # These pinned platform wheels install directly into site-packages.
        with zipfile.ZipFile(path) as wheel:
            if any(".data/" in name for name in wheel.namelist()):
                raise ValueError("Unexpected wheel layout")
            wheel.extractall(runtime / "lib")
    elif path.suffix == ".argosmodel":
        pair = path.stem.split("-")[1]
        # Keep attribution and the inference files. Do not install Stanza.
        with zipfile.ZipFile(path) as package:
            for name in ("README.md", "metadata.json", "sentencepiece.model", "model/config.json",
                         "model/model.bin", "model/shared_vocabulary.json"):
                out = runtime / pair / name
                out.parent.mkdir(parents=True, exist_ok=True)
                with package.open(path.stem + "/" + name) as data, out.open("wb") as dest:
                    shutil.copyfileobj(data, dest)
    else:
        shutil.copyfile(path, runtime / path.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    if args.output.exists():
        parser.error("--output must be a new directory")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.cache.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((HERE / "assets.json").read_text("utf-8"))
    with tempfile.TemporaryDirectory(dir=args.output.parent) as tmp:
        out = Path(tmp) / "bundle"
        runtime = out / "runtime"
        runtime.mkdir(parents=True)
        for name, asset in manifest.items():
            unpack(acquire(args.cache, name, asset, args.offline), runtime)
        for name in ("serve.py", "roomcircuit-translation.service", "assets.json", "README.md", "check.py"):
            shutil.copyfile(HERE / name, out / name)
        out.rename(args.output)
    print("Ready at", args.output)


if __name__ == "__main__":
    main()
