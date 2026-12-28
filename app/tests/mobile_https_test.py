#!/usr/bin/env python3
"""Run the Switch HTTP client over real loopback TLS, with libnx IPC mocked."""
from concurrent.futures import ThreadPoolExecutor
import ctypes as c
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from pathlib import Path
import shlex
import socket
import ssl
import subprocess
import sys
import tempfile
import threading

HERE = Path(__file__).resolve().parent
TOKEN = b'Aa0_-' * 8 + b'xyz'
START = b'/api/switch/pair/start'
INBOX = b'/api/switch/inbox'
PLAIN = b'Content-Type: text/plain; charset=utf-8\r\n'
BODY = 'state=empty\nname=晚风=Blue\n'.encode()
BRIDGE = c.CFUNCTYPE(c.c_int, c.c_char, c.c_void_p, c.c_int)


def frame(body=BODY, status=200, extra=b'', length=None, content_type=PLAIN):
    if length is None:
        length = str(len(body)).encode()
    return (b'HTTP/1.1 %d Reply\r\n' % status + content_type + extra +
            b'Content-Length: ' + length + b'\r\n\r\n' + body)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        data = self.rfile.read(int(self.headers['Content-Length']))
        self.server.requests.append((self.path, self.headers, data))
        self.server.received.set()
        try:
            self.wfile.write(self.server.packet)
        except OSError:
            pass


def build(directory, host, default_origin=False):
    library = directory / (host + '.so')
    defines = [] if default_origin else ['-DMOBILE_HOST="' + host + '"']
    subprocess.run(shlex.split(os.environ.get('CC', 'cc')) + [
        '-std=gnu11', '-Wall', '-Wextra', '-Werror', '-pthread', '-O2', '-fPIC',
        '-dynamiclib' if sys.platform == 'darwin' else '-shared', *defines,
        '-I', str(HERE / 'mobile_https_mock'), str(HERE.parent / 'source/mobile_https.c'),
        '-o', str(library),
    ], check=True, timeout=30)
    api = c.CDLL(str(library))
    api.configure.argtypes = [c.c_int, BRIDGE]
    api.mobile_https_post.argtypes = [c.c_char_p, c.c_char_p, c.c_char_p, c.c_void_p, c.c_size_t]
    api.mobile_https_poll.argtypes = [c.c_bool]
    for method in (api.configure, api.expire_request, api.mobile_https_reset, api.mobile_https_poll):
        method.restype = None
    return api


class Client:
    def __init__(self, directory, host, server, default_origin=False):
        self.api = build(directory, host, default_origin)
        self.server = server
        self.host = host
        self.bridge = BRIDGE(self.call)
        self.trusted = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        self.trusted.load_verify_locations(cafile=str(directory / 'cert.pem'))
        self.untrusted = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        self.sock = None
        self.stalled = threading.Event()
        self.cancelled = threading.Event()

    def call(self, op, buffer, n):
        # Every transport step goes through this adapter, including the
        # nonblocking retries. Keep Python exceptions from crossing ctypes.
        try:
            if op == b'D':
                if self.fault == 'dns':
                    self.stalled.set()
                    assert self.cancelled.wait(3)
                    return -1
                return 0
            if op == b'X':
                assert n == 17
                self.cancelled.set()
                return 0
            if op == b'H':
                host = c.string_at(buffer).decode()
                assert host == self.host and self.sock is None
                context = self.untrusted if self.fault == 'unknown-ca' else self.trusted
                raw = socket.fromfd(n, socket.AF_INET, socket.SOCK_STREAM)
                raw.setblocking(False)
                self.sock = context.wrap_socket(raw, server_hostname=host, do_handshake_on_connect=False)
                return 0
            if op == b'F':
                return self.fault if isinstance(self.fault, int) else 0
            if op == b'C':
                if self.sock is not None:
                    self.sock.close()
                    self.sock = None
                return 0
            if self.fault == op:
                self.stalled.set()
                return -2
            if op not in self.tried:
                self.tried.add(op)
                return -2
            if op == b'T':
                self.sock.do_handshake()
                return 0
            if op == b'W':
                return self.sock.send(c.string_at(buffer, min(n, 17)))
            assert op == b'R'
            data = self.sock.recv(min(n, self.fragment))
            c.memmove(buffer, data, len(data))
            return len(data)
        except (ssl.SSLWantReadError, ssl.SSLWantWriteError):
            return -2
        except ssl.SSLCertVerificationError:
            self.bad_cert = True
            return -1
        except BaseException as exc:
            self.error = exc
            return -1

    def request(self, packet=None, expected=200, body=BODY, path=INBOX, token=TOKEN,
                payload=b'{}', capacity=1024, fragment=13, fault=None, interrupt=None, sent=True):
        self.error = None
        self.bad_cert = False
        self.tried = set()
        self.fragment = fragment
        self.fault = fault
        self.stalled.clear()
        self.cancelled.clear()
        self.server.packet = frame() if packet is None else packet
        self.server.received.clear()
        previous = len(self.server.requests)
        self.api.configure(self.server.server_port, self.bridge)
        self.api.mobile_https_reset()
        response = c.create_string_buffer(b'!' * 1030)
        if interrupt == 'before':
            self.api.mobile_https_poll(True)
        with ThreadPoolExecutor(max_workers=1) as pool:
            post = pool.submit(self.api.mobile_https_post, path, token, payload, response, capacity)
            if interrupt in ('cancel', 'timeout'):
                assert self.stalled.wait(3)
                if fault == b'R':
                    # Wait for receipt before intentionally aborting the SSL read.
                    assert self.server.received.wait(3)
                if interrupt == 'timeout':
                    self.api.expire_request()
                self.api.mobile_https_poll(interrupt == 'cancel')
            status = post.result(timeout=10)
        self.api.configure(self.server.server_port, self.bridge)  # checks resource balance
        if self.error:
            raise self.error
        assert self.sock is None and status == expected, (status, expected, fault)
        assert response.value == (body if status else b'')
        assert response.raw[capacity:1030] == b'!' * (1030 - capacity)
        assert len(self.server.requests) == previous + sent
        if sent:
            route, headers, data = self.server.requests[-1]
            assert route.encode() == path and headers['Host'] == self.host
            assert headers.get_all('Authorization', []) == (['Bearer ' + token.decode()] if token else [])
            assert headers['Content-Type'] == 'application/json' and headers['Accept'] == 'text/plain'
            assert headers['Connection'] == 'close' and headers['Accept-Encoding'] == 'identity'
            assert headers['Cache-Control'] == 'no-store' and data == payload


def exercise(directory, server):
    c1 = Client(directory, 'device.test', server)
    c1.request(path=START, token=None, capacity=len(BODY) + 1, fragment=1)
    for route in ('pair/poll', 'pair/confirm', 'pair/cancel', 'inbox', 'accept', 'dismiss', 'unlink'):
        data = b'{"claim":"' + b'x' * 64 + b'"}' if route == 'pair/confirm' else b'{}'
        c1.request(path=b'/api/switch/' + route.encode(), payload=data)
    assert server.sni == ['device.test'] * 8
    Client(directory, '127.0.0.1', server).request()
    for status in (401, 409, 410, 429, 500):
        c1.request(frame(b'error', status), expected=status, body=b'error')
    c1.request(frame(b'x' * 1023), body=b'x' * 1023)
    c1.request(frame(b''), body=b'', capacity=1)
    c1.request(frame().replace(PLAIN, b'content-type:text/plain;charset=UTF-8\r\n'))
    c1.request(expected=0, capacity=len(BODY))
    for packet in [
        frame(status=307, extra=b'Location: https://elsewhere.test/\r\n'),
        frame(status=401, content_type=b'Content-Type: text/html\r\n'),
        frame(content_type=b''), frame(extra=PLAIN), frame(extra=b'content-length: 3\r\n'),
        frame(extra=b'transfer-encoding: chunked\r\n'), frame(extra=b'Content-Encoding: gzip\r\n'),
        frame(extra=b'Content-Length : 2\r\n'), frame(extra=b'X-Test: A\0B\r\n'),
        frame(extra=b'X-Test: ' + b'a' * 4096 + b'\r\n'),
        frame(b'a\0b'), frame(b'x' * 1024), frame(length=b''), frame(length=b'-1'),
        frame(length=b'1' * 30), frame(length=b'1x'), frame()[:-1], frame() + b'x',
        frame().replace(b'200', b'2000'), frame().replace(b'HTTP/1.1', b'HTTP/2.0'),
        b'HTTP/1.1 200 OK\r\n' + PLAIN + b'\r\n' + BODY,
    ]:
        c1.request(packet, expected=0, fragment=6000)
    for args in [
        dict(path=START), dict(token=None), dict(path=b'https://elsewhere.test/'),
        dict(path=INBOX + b'?token=test'), dict(path=INBOX + b'\r\nBad: data'),
        dict(token=TOKEN[:-1] + b'\r'), dict(token=TOKEN[:-1]), dict(payload=b'x' * 129),
        dict(interrupt='before'),
    ]:
        c1.request(expected=0, sent=False, **args)

    for mask in (1, 2, 4):
        c1.request(expected=0, fault=mask, sent=False)
    c1.request(expected=0, fault='unknown-ca', sent=False)
    assert c1.bad_cert
    for host in ('wrong.test', '127.0.0.2'):
        wrong = Client(directory, host, server)
        wrong.request(expected=0, sent=False)
        assert wrong.bad_cert
    for interrupt in ('cancel', 'timeout'):
        for fault in ('dns', b'T', b'W', b'R'):
            c1.request(expected=0, fault=fault, interrupt=interrupt, sent=fault == b'R')
            assert c1.cancelled.is_set() == (fault == 'dns')
            c1.request()
    print('PASS mobile HTTPS: all 8 paths, verified loopback TLS, framing, revocation, cancellation and recovery')


def main():
    with tempfile.TemporaryDirectory(prefix='mobile-https-') as tmp:
        directory = Path(tmp)
        subprocess.run([
            'openssl', 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
            '-subj', '/CN=device.test', '-addext', 'subjectAltName=DNS:device.test,IP:127.0.0.1',
            '-keyout', 'key.pem', '-out', 'cert.pem',
        ], cwd=directory, check=True, timeout=15, stderr=subprocess.PIPE)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(str(directory / 'cert.pem'), str(directory / 'key.pem'))
        with HTTPServer(('127.0.0.1', 0), Handler) as server:
            server.requests = []
            server.received = threading.Event()
            server.sni = []
            context.set_servername_callback(lambda _sock, host, _ctx: server.sni.append(host))
            server.socket = context.wrap_socket(server.socket, server_side=True)
            thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
            thread.start()
            try:
                exercise(directory, server)
            finally:
                server.shutdown()
                thread.join()


if __name__ == '__main__':
    main()
