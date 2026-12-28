#!/usr/bin/env python3
"""Exercise the NRO companion with deterministic worker, network and SD fixtures."""
import os
from pathlib import Path
import shlex
import subprocess
import tempfile

root = Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory(prefix='roomcircuit-mobile-') as tmp:
    directory = Path(tmp)
    for location in ['lanywhere', 'switch/RoomCircuit/data', 'config/RoomCircuit/data']:
        (directory / 'sdmc:' / location).mkdir(parents=True)
    sources = ['app/source/' + part + '.c' for part in
               ('mobile_link', 'mobile_storage', 'mobile_protocol', 'mobile_qr', 'lobby_model', 'roomcircuit_storage')]
    subprocess.run(shlex.split(os.environ.get('CC', 'cc')) + [
        '-std=c11', '-D_POSIX_C_SOURCE=200809L', '-Wall', '-Wextra', '-Werror',
        '-Iapp/tests/mobile_mock', '-Iapp/source', '-DMOBILE_HOST="device.test"',
        'app/tests/mobile_link_test.c', *sources, '-o', str(directory/'test'),
    ], cwd=root, check=True, timeout=30)
    subprocess.run([str(directory/'test')], cwd=directory, check=True, timeout=12)
