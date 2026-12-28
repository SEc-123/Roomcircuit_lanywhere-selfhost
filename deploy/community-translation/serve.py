#!/usr/bin/env python3
"""Loopback-only English / simplified Chinese translation for community chat."""

import argparse
import ctypes
import json
import os
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

MAX_CHARS = 500
MAX_BODY = 8192
MAX_TOKENS = 96
MAX_OUTPUT = 256
MAX_SECONDS = 5
HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]")
PROTECTED = re.compile(r"((?:https?://|www\.)[^\s，。！？]+|@[\w-]+|[\U0001f300-\U0001faff\ufe0f\u200d]+)")
UNSAFE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]")


def parse_request(body):
    if not isinstance(body, dict) or body.get("format", "text") != "text":
        raise ValueError
    q, source, target = body.get("q"), body.get("source", "auto"), body.get("target")
    if not isinstance(q, str) or not q.strip() or len(q) > MAX_CHARS or UNSAFE.search(q):
        raise ValueError
    if target not in ("zh", "en") or source not in ("zh", "en", "auto"):
        raise ValueError
    if source == "auto":
        # Script detection only. A Latin alphabet by itself does not prove English.
        sample = PROTECTED.sub("", q)
        if re.search(r"[\u3040-\u30ff\uac00-\ud7af\u0400-\u052f\u0600-\u06ff]", sample):
            raise ValueError
        if HAN.search(sample):
            source = "zh"
        elif re.search(r"[A-Za-z]", sample):
            source = "en"
        else:
            raise ValueError
    return q, source, target


def chunks(tokens):
    """Prefer sentence boundaries and never silently truncate the source."""
    while len(tokens) > MAX_TOKENS:
        end = next((i for i in range(MAX_TOKENS, MAX_TOKENS // 2, -1)
                    if tokens[i - 1].endswith((".", "?", "!", "。", "？", "！"))), MAX_TOKENS)
        yield tokens[:end]
        tokens = tokens[end:]
    if tokens:
        yield tokens


class Engine:
    def __init__(self, runtime):
        # Select oneDNN before importing CT2. Packed MKL weights can double RSS.
        os.environ.update(CT2_USE_MKL="0", CT2_USE_EXPERIMENTAL_PACKED_GEMM="0",
                          OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1")
        sys.path.insert(0, str(runtime / "lib"))
        import ctranslate2
        import sentencepiece
        self.ct, self.sp = ctranslate2, sentencepiece
        self.runtime = runtime
        self.source = self.model = self.tokenizer = None
        self.last_use = 0
        for pair in ("zh_en", "en_zh"):
            directory = runtime / pair
            if not (directory / "sentencepiece.model").is_file() or not self.ct.contains_model(str(directory / "model")):
                raise RuntimeError("Missing translation data for " + pair)

    def release(self):
        if self.model is not None:
            self.model.unload_model()
            self.model = self.source = self.tokenizer = None
            self.ct.clear_cpu_allocator_cache()
            # The supported deployment is Linux with glibc.
            ctypes.CDLL(None).malloc_trim(0)

    def translate(self, q, source, target):
        if source == target:
            return q
        deadline = time.monotonic() + MAX_SECONDS
        if self.source != source:
            self.release()
            directory = self.runtime / (source + "_" + target)
            self.model = self.ct.Translator(str(directory / "model"), device="cpu",
                                            compute_type="int8", inter_threads=1, intra_threads=1)
            self.tokenizer = self.sp.SentencePieceProcessor(model_file=str(directory / "sentencepiece.model"))
            self.source = source
        self.last_use = time.monotonic()
        spans = PROTECTED.split(q)
        for index in range(0, len(spans), 2):
            text = spans[index]
            if not (HAN.search(text) if source == "zh" else re.search(r"[A-Za-z]", text)):
                continue
            first = text[:len(text) - len(text.lstrip())]
            last = text[len(text.rstrip()):]
            spans[index] = first + self.translate_text(text.strip(), target, deadline) + last
        return "".join(spans)

    def translate_text(self, text, target, deadline):
        parts = []
        for tokens in chunks(self.tokenizer.encode(text, out_type=str)):
            if time.monotonic() >= deadline:
                raise RuntimeError("Translation timed out")
            result = self.model.translate_batch(
                [tokens], beam_size=1, max_input_length=MAX_TOKENS, max_decoding_length=MAX_OUTPUT,
                replace_unknowns=True, callback=lambda _: time.monotonic() >= deadline,
            )[0].hypotheses[0]
            if time.monotonic() >= deadline or not result or len(result) >= MAX_OUTPUT:
                raise RuntimeError("Incomplete translation")
            parts.append("".join(result).replace("▁", " ").strip())
        return (" " if target == "en" else "").join(parts)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # Never log request paths, chat text, keys or model output.

    def reply(self, status, data):
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, {"ok": True, "languages": ["en", "zh"]})
        self.reply(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/translate":
            return self.reply(404, {"error": "not_found"})
        if self.headers.get_content_type() != "application/json":
            return self.reply(415, {"error": "json_required"})
        try:
            if "Transfer-Encoding" in self.headers or len(self.headers.get_all("Content-Length", [])) != 1:
                raise ValueError
            length = int(self.headers["Content-Length"])
            if not 0 < length <= MAX_BODY:
                return self.reply(413, {"error": "invalid_size"})
            q, source, target = parse_request(json.loads(self.rfile.read(length).decode("utf-8")))
        except (ValueError, RecursionError):
            return self.reply(400, {"error": "invalid_or_unsupported"})
        try:
            output = self.server.engine.translate(q, source, target)
        except Exception:
            self.server.engine.release()
            return self.reply(503, {"error": "translation_unavailable"})
        self.reply(200, {"translatedText": output, "detectedLanguage": {"language": source}})


class Server(HTTPServer):
    # A single inference at a time, including when switching languages.
    request_queue_size = 4
    timeout = 2

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(self.timeout)
        return conn, addr

    def service_actions(self):
        if self.engine.model is not None and time.monotonic() - self.engine.last_use >= self.idle:
            self.engine.release()

    def handle_error(self, *_):
        # Never echo request data in exception tracebacks.
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, default=Path(__file__).resolve().parent / "runtime")
    parser.add_argument("--port", type=int, default=5108)
    parser.add_argument("--idle", type=int, default=30, help="seconds before unloading the model")
    args = parser.parse_args()
    with Server(("127.0.0.1", args.port), Handler) as server:
        server.engine = Engine(args.runtime.resolve())
        server.idle = args.idle
        server.serve_forever()
