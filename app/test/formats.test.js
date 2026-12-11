'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// One way to write each kind of number across the page (review R-0412-03,
// 05.12.2026). The formatters are lifted out of app.js and run as written.
function formats() {
  const src = fs.readFileSync(path.join(__dirname, '../src/dashboard/public/app.js'), 'utf8');
  const lift = (head) => {
    const at = src.indexOf(head);
    assert.ok(at >= 0, `app.js must still have ${head}`);
    return src.slice(at, src.indexOf('\n}', at) + 2);
  };
  const start = src.indexOf('const NONE = ');
  const consts = src.slice(start, src.indexOf('\n', src.indexOf('const num = ', start)) + 1);
  const code = [consts, ...['function fmtMs', 'function fmtDuration', 'function fmtPct', 'function fmtBytes', 'function fmtLong', 'function signedMs'].map(lift)].join('\n');
  return vm.runInNewContext(`${code}\n({ fmtMs, fmtDuration, fmtPct, fmtBytes, fmtLong, signedMs })`);
}

const f = formats();
const sp = (s) => s.replace(/ /g, ' ');

test('times: ms below a second, s above, and a dash for none', () => {
  assert.equal(sp(f.fmtMs(850.4)), '850 ms');
  assert.equal(sp(f.fmtMs(999.6)), '1.00 s', 'never "1000 ms"');
  assert.equal(sp(f.fmtMs(1250)), '1.25 s');
  assert.equal(f.fmtMs(null), '–');
});

test('differences: a real minus, and 0 ms with no sign', () => {
  assert.equal(sp(f.signedMs(-80)), '−80 ms');
  assert.equal(sp(f.signedMs(1250)), '+1.25 s');
  assert.equal(sp(f.signedMs(0.3)), '0 ms');
  assert.equal(sp(f.signedMs(-0.4)), '0 ms');
  assert.equal(f.signedMs(undefined), '–');
});

test('durations in one form, without an empty second unit', () => {
  const s = 1000; const m = 60 * s; const h = 60 * m; const d = 24 * h;
  assert.equal(f.fmtDuration(41 * s), '41s');
  assert.equal(f.fmtDuration(10 * m), '10m');
  assert.equal(f.fmtDuration(h + 30 * m), '1h 30m');
  assert.equal(f.fmtDuration(2 * h), '2h');
  assert.equal(f.fmtDuration(3 * d), '3d');
  assert.equal(f.fmtDuration(2 * d + 9 * h), '2d 9h');
  assert.equal(f.fmtLong(10 * m), '10m');
  assert.equal(f.fmtLong(90 * m), '1h 30m');
  assert.equal(f.fmtLong(5 * h + 2 * m), '5h');
  assert.equal(f.fmtLong(2 * d + 9 * h), '2d 9h');
  assert.equal(f.fmtLong(2 * d), '2d');
});

test('sizes step B, kB, MB, GB, TB and never read 0.0 MB', () => {
  assert.equal(sp(f.fmtBytes(512)), '512 B');
  assert.equal(sp(f.fmtBytes(24000)), '24 kB');
  assert.equal(sp(f.fmtBytes(700000)), '700 kB');
  assert.equal(sp(f.fmtBytes(999700)), '1 MB', 'never "1,000 kB"');
  assert.equal(sp(f.fmtBytes(12.3e6)), '12 MB');
  assert.equal(sp(f.fmtBytes(1.34e9)), '1.3 GB');
  assert.equal(sp(f.fmtBytes(999.97e9)), '1.0 TB', 'never "1000.0 GB"');
  assert.equal(sp(f.fmtBytes(2.44e12)), '2.4 TB');
});

test('percent whole, a small share as under 1%', () => {
  assert.equal(f.fmtPct(33.33), '33%');
  assert.equal(f.fmtPct(0.2), 'under 1%');
  assert.equal(f.fmtPct(0), '0%');
  assert.equal(f.fmtPct(99.7), '99%', 'not all is not 100%');
  assert.equal(f.fmtPct(100), '100%');
  assert.equal(f.fmtPct(null), '–');
});
