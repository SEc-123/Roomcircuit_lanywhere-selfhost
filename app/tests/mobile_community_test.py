#!/usr/bin/env python3
"""Exercise the C wire protocol over loopback TLS against the community HTTP handler.

Requires Node 24 with server/community dependencies installed. Uses the public
browser endpoints, a temporary CA, in-memory SQLite and a synthetic room feed.
"""
import ctypes as c
import http.client
import ipaddress
import json
import re
import os
from pathlib import Path
import shlex
import ssl
import subprocess
import sys
import tempfile

from mobile_https_test import Client

ROOT = Path(__file__).resolve().parents[2]
PROFILE = (ROOT / 'common/relay_profile.h').read_text()
ADDRESS = str(ipaddress.IPv4Address(re.search(r'#define RELAY_PROFILE_IPV4 "([^"]+)"', PROFILE)[1]))
SERVER = r'''
const https = require('node:https');
const fs = require('node:fs');
const {createCommunity} = require('./server/community/server');
const locator = Buffer.alloc(64);
locator.write('ABC234', 44);
const game = '0100a3d008c5c000', id = '12ab'.repeat(8);
const room = {id,game,nodeId:0,joinable:true,players:2,max:4,
  target:{game,code:'ABC234',nodeId:0,flags:1,provider:'self',
          locatorHash:require('node:crypto').createHash('sha256').update(locator).digest('hex')}};
const state = {online:true,rooms:[{id,game,nodeId:0,players:2,max:4}],events:[],games:[],available:1,total:1};
const service = createCommunity({background:false,env:{
  ROOMCIRCUIT_DB:':memory:',ROOMCIRCUIT_COMMUNITY_KEY:'t'.repeat(32),ROOMCIRCUIT_ORIGIN:'https://'+process.argv[3]},
  plansFactory:()=>({snapshot:()=>state,refresh:async()=>true,getRoom:k=>k===id?room:null,getEvent:()=>null})});
const server = https.createServer({key:fs.readFileSync(process.argv[1]),cert:fs.readFileSync(process.argv[2])},
  service.server.listeners('request')[0]);
server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
process.stdin.once('end',()=>server.close(async()=>{await service.close();process.exit(0);}));
process.stdin.resume();
'''
ADAPTER = r'''
#include "mobile_protocol.h"
#include <string.h>
int request_data(int op, const char *arg, const char **path, char *body) {
    return mobile_request(op,arg,path,body);
}
int decode(int op, char *body, char *credential, char *value, char *check) {
    MobileReply reply;
    if (!mobile_parse(op,body,&reply,credential)) return 0;
    strcpy(value,reply.nonce[0] ? reply.nonce : reply.claim[0] ? reply.claim : reply.invite.id);
    strcpy(check,reply.check);
    if (reply.invite.id[0]) {
        LobbyNodeRoom row = {.group={.code="ABC234",.game_id=UINT64_C(0x0100A3D008C5C000)},
            .node_id=0,.flags=NodeRoomDirect,.locator={.code="ABC234"}};
        return mobile_matches(&reply.invite, &row.group, "self", &row);
    }
    return 1;
}
'''


def exercise(directory, port):
    src = ROOT / 'app/source'
    lib = directory / 'protocol.so'
    (directory / 'adapter.c').write_text(ADAPTER)
    subprocess.run(shlex.split(os.environ.get('CC', 'cc')) + [
        '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-fPIC',
        '-dynamiclib' if sys.platform == 'darwin' else '-shared', '-I', str(src),
        str(directory / 'adapter.c'), str(src/'mobile_protocol.c'), str(src/'lobby_model.c'),
        '-o', str(lib),
    ], check=True, timeout=30)
    wire = c.CDLL(str(lib))
    transport = Client(directory, ADDRESS, None, default_origin=True)
    transport.fault = None
    transport.error = None
    transport.fragment = 37

    def device(op, bearer=None, argument=None, status=200):
        path, body = c.c_char_p(), c.create_string_buffer(80)
        assert wire.request_data(op, argument, c.byref(path), body)
        transport.tried = set()
        transport.api.configure(port, transport.bridge)
        transport.api.mobile_https_reset()
        response = c.create_string_buffer(1024)
        actual = transport.api.mobile_https_post(path.value, bearer, body.value, response, len(response))
        transport.api.configure(port, transport.bridge)
        if transport.error:
            raise transport.error
        assert actual == status, (path.value, actual, status)
        if status != 200:
            return
        next_key = c.create_string_buffer(44)
        value = c.create_string_buffer(65)
        check = c.create_string_buffer(7)
        assert wire.decode(op, response, next_key, value, check), path.value
        return next_key.value, value.value, check.value.decode()

    headers = {'Host': ADDRESS, 'Origin': 'https://' + ADDRESS,
               'Content-Type': 'application/json', 'X-RoomCircuit': '1'}

    def browser(action=None, **payload):
        connection = http.client.HTTPSConnection('127.0.0.1', port, context=transport.trusted, timeout=5)
        try:
            if action:
                connection.request('POST', '/api/community', json.dumps({
                    'action': 'device.' + action, 'payload': payload}), headers=headers)
            else:
                connection.request('GET', '/api/community/bootstrap', headers=headers)
            response = connection.getresponse()
            data = json.loads(response.read())
            assert response.status == 200, (action, response.status, data.get('error'))
            if not action:
                headers['Cookie'] = '; '.join(v.split(';', 1)[0] for k,v in response.getheaders()
                                                if k.lower() == 'set-cookie')
                headers['X-RC-User'] = data['me']['id']
            return data
        finally:
            connection.close()

    # Numeric values follow enum MobileOp in mobile_protocol.h.
    start, poll, confirm, cancel, inbox, accept, dismiss, unlink = range(2, 10)
    browser()
    secret, nonce, _ = device(start)
    device(cancel, secret)
    device(poll, secret, status=401)
    secret, nonce, _ = device(start)
    assert not device(poll, secret)[1]
    phone = browser('claim', nonce=nonce.decode())
    _, claim, digits = device(poll, secret)
    assert phone['check'] == digits and phone['claim'].encode() == claim
    assert browser('list')['devices'] == []
    token, _, _ = device(confirm, secret, claim)
    assert token != secret and len(token) == 43
    device(confirm, secret, claim, status=401)
    linked = browser('status', claim=claim.decode())['device']
    assert not device(inbox, token)[1]
    for op in [dismiss, accept]:
        browser('send', deviceId=linked['id'], roomId='12ab' * 8)
        invitation = device(inbox, token)[1]
        assert invitation
        received = device(op, token, invitation)
        if op == accept:
            assert received[1] == invitation
        device(accept, token, invitation, status=410)
        assert not device(inbox, token)[1]
    device(unlink, token)
    device(inbox, token, status=401)
    assert browser('list')['devices'] == []
    print('PASS C Switch transport and wire parser against live community HTTP routes over loopback TLS')


def main():
    with tempfile.TemporaryDirectory(prefix='rc-mobile-e2e-') as tmp:
        directory = Path(tmp)
        subprocess.run([
            'openssl', 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
            '-subj', '/CN=device.test', '-addext', 'subjectAltName=IP:127.0.0.1,IP:' + ADDRESS,
            '-keyout', 'key.pem', '-out', 'cert.pem',
        ], cwd=directory, check=True, timeout=15, stderr=subprocess.PIPE)
        node = subprocess.Popen([os.environ.get('NODE','node'), '-e', SERVER,
                                 str(directory/'key.pem'), str(directory/'cert.pem'), ADDRESS],
                                cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            port = int(node.stdout.readline())
            exercise(directory, port)
        finally:
            node.stdin.close()
            try:
                node.wait(timeout=5)
            except subprocess.TimeoutExpired:
                node.kill()
                node.wait()
        assert node.returncode == 0


if __name__ == '__main__':
    main()
