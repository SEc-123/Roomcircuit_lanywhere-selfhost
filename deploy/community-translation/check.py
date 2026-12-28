#!/usr/bin/env python3
"""Exercise both local models and verify the HTTP contract using synthetic text."""

import argparse
import http.client
import json
import re


def request(data=None, expected=200):
    connection = http.client.HTTPConnection("127.0.0.1", args.port, timeout=8)
    try:
        if data is None:
            connection.request("GET", "/health")
        else:
            connection.request("POST", "/translate", json.dumps(data), {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != expected or response.getheader("Cache-Control") != "no-store":
            raise RuntimeError(f"Unexpected HTTP response {response.status}")
        return json.loads(response.read())
    finally:
        connection.close()


def check(q, target, detected, pattern, source="auto"):
    data = request({"q": q, "source": source, "target": target, "format": "text"})
    output = data["translatedText"]
    if data["detectedLanguage"]["language"] != detected or not re.search(pattern, output, re.I):
        raise RuntimeError("Translation check failed")
    print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=5108)
    args = parser.parse_args()
    if not request()["ok"]:
        raise RuntimeError("Health check failed")
    check("I left a purple bicycle in front of the library yesterday.", "zh", "en", "图书馆")
    check("我得先去买点牛奶，半小时以后再来找你。", "en", "zh", "milk")
    check("@BlueFox 昨天我把红色箱子放在桥附近了。", "en", "zh", "^@BlueFox .+bridge", "zh")
    check("Same language", "en", "en", "^Same language$")
    request({"q": "a" * 501, "target": "zh"}, 400)
    request({"q": "Hallo", "source": "de", "target": "zh"}, 400)
    request({"q": "こんにちは", "source": "auto", "target": "en"}, 400)
    request({"q": "hello", "target": "zh", "format": "html"}, 400)
    print("English and Chinese translation ready")
