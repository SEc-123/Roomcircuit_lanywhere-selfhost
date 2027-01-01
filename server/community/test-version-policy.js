'use strict';
// Compare the same edition and update pairs using Switch and web code.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { canonical, incompatible } = require('./web/version.js');

test('display versions are numeric triples and unknown values do not block a plan', () => {
    assert.equal(canonical('V004.000.01'), '4.0.1');
    for (const bad of [null, 3, {}, '1.0', '-1.1.1', '1.0.0-dev', '0.0.0', '1.2.1024', '3.1.2\n']) {
        assert.equal(canonical(bad), '');
        assert.equal(incompatible('0100152000022000', '4.0.1', bad), false);
    }
    assert.equal(incompatible('0100152000022000', '4.0.1', '4.0.0'), true);
    assert.equal(incompatible('0100152000022000', '2.0.0', '2.0.1'), false);
});

test('plan and Switch version policies agree across edition and update boundaries', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-version-policy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const header = path.resolve(__dirname, '../../common/game_update_compatibility.h');
    const apps = new Set(Array.from(fs.readFileSync(header, 'utf8').matchAll(/case UINT64_C\(0x([0-9A-F]{16})\)/g), m => m[1]));
    assert.ok(apps.size >= 11);
    apps.add('01006F8002326000');
    const versions = ['0.1.1','1.0.0','1.2.0','1.2.1','1.2.2','1.3.0','1.4.0','1.5.1','v3.1.0',
        '4.0.0','V4.0.1','4.0.2','6.0.0','7.0.0','1023.1023.1023','0.0.0','unknown'];
    const file = path.join(dir, 'check.c'), exe = path.join(dir, 'check');
    fs.writeFileSync(file, `#include <stdio.h>
#include "game_update_compatibility.h"
int main(void) {
    unsigned long long app;
    char a[16], b[16];
    while (scanf("%llx %15s %15s", &app, a, b) == 3)
        putchar(room_game_updates_incompatible(app, a, b) ? '1' : '0');
    return 0;
}`);
    execFileSync('cc', ['-std=c11', '-I'+path.dirname(header), file, '-o', exe]);
    const inputs = [];
    for (const app of apps) for (const a of versions) for (const b of versions) inputs.push([app, a, b]);
    const splatoon = '0100C2500FC20000';
    const releases = [
        '1.0.0', '1.1.0', '1.1.1', '1.1.2', '1.2.0', '1.2.1', '2.0.0', '2.0.1', '2.1.0',
        '2.1.1', '3.0.0', '3.0.1', '3.1.0', '3.1.1', '4.0.0', '4.0.1', '4.0.2', '4.1.0',
        '5.0.0', '5.0.1', '5.1.0', '5.2.0', '6.0.0', '6.0.1', '6.0.2', '6.1.0', '7.0.0',
        '7.1.0', '7.2.0', '8.0.0', '8.1.0', '9.0.0', '9.1.0', '9.2.0', '9.3.0', '10.0.0',
        '10.0.1', '10.1.0', '11.0.0', '11.0.1', '11.1.0', '11.2.0', '11.3.0', '12.0.0', '12.0.1',
    ];
    for (const a of releases) {
        for (const b of releases) {
            assert.equal(incompatible(splatoon, a, b), a !== b, `Splatoon 3 ${a} vs ${b}`);
            inputs.push([splatoon, a, b]);
        }
        for (const b of ['11.3.1', '12.0.2', 'unknown', 'v' + a]) {
            assert.equal(incompatible(splatoon, a, b), false, `Splatoon 3 ${a} vs ${b}`);
            inputs.push([splatoon, a, b], [splatoon, b, a]);
        }
    }
    const native = execFileSync(exe, [], {input: inputs.map(pair=>pair.join(' ')).join('\n'), encoding:'utf8'});
    assert.equal(native.length, inputs.length);
    inputs.forEach(([app, a, b], i) => assert.equal(incompatible(app, a, b), native[i] === '1', [app,a,b].join(' ')));
});
