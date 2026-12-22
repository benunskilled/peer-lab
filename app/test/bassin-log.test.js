'use strict';

// How Bassin hears of blocks, read off its CKPool log (21.12.2026).

const test = require('node:test');
const assert = require('node:assert/strict');
const bassinLog = require('../src/lib/bassin-log');

const IPC = [
  '[2026-12-20 09:02:03.659] IPC block hash c406d6e8e8619727bc56e1c67a11387bbb99db14251d00000000000000000000 height 980905',
  '[2026-12-20 09:02:03.679] Block hash changed to 000000000000000000001d2514db99bb7b38117ac6e156bc279761e8e8d606c4',
  '[2026-12-20 09:02:10.001] Pool:{"runtime": 60}',
].join('\n');
const ZMQ = [
  '[2026-12-20 10:04:02.322] Block hash changed to 0000000000000000000131c9c02f1ce0dc85294fc6cf11e51a71fa3cd6c29f52',
  '[2026-12-20 09:02:10.001] Pool:{"runtime": 60}',
].join('\n');

test('the newest block line tells IPC from ZMQ; no block line, nothing', () => {
  assert.equal(bassinLog.parse(IPC), 'ipc');
  assert.equal(bassinLog.parse(ZMQ), 'zmq');
  assert.equal(bassinLog.parse(`${IPC}\n${ZMQ}`), 'zmq', 'restarted without IPC: the newest block counts');
  assert.equal(bassinLog.parse(`${ZMQ}\n${IPC}`), 'ipc');
  // An IPC line of another block does not count (the hash, byte-reversed).
  assert.equal(bassinLog.parse(`${IPC.split('\n')[0]}\n${ZMQ}`), 'zmq');
  assert.equal(bassinLog.parse('[x] Pool:{}\n'), null);
  assert.equal(bassinLog.parse(''), null);
});

test('reads only the tail, and an error or a refusal leaves it unknown', async () => {
  let asked;
  bassinLog._setFetchForTest(async (url, opts) => { asked = { url, opts }; return { ok: true, text: async () => IPC }; });
  await bassinLog._readForTest();
  assert.equal(bassinLog.current(), 'ipc');
  assert.equal(asked.url, 'http://bassin_ui_1:8080/ckpool.log');
  assert.equal(asked.opts.headers.Range, 'bytes=-16384');

  bassinLog._setFetchForTest(async () => ({ ok: false, status: 401, text: async () => '' }));
  await bassinLog._readForTest();
  assert.equal(bassinLog.current(), null, 'behind a password one day: the switch decides');

  bassinLog._setFetchForTest(async () => { throw new Error('getaddrinfo ENOTFOUND bassin_ui_1'); });
  await bassinLog._readForTest();
  assert.equal(bassinLog.current(), null);
});

test('a tail without a block, or cut between the two lines, keeps what was known (review 22.12.2026)', async () => {
  const serve = async (text) => { bassinLog._setFetchForTest(async () => ({ ok: true, text: async () => text })); await bassinLog._readForTest(); };
  const quiet = '[2026-12-20 10:30:00.001] Pool:{"runtime": 60}\n'.repeat(400).slice(-16384);
  const cut = (ZMQ + '\n' + quiet).slice(0, 16384);
  await serve(cut);
  assert.equal(bassinLog.current(), null, 'nothing known yet: the switch decides');
  let text = IPC;
  bassinLog._setFetchForTest(async () => ({ ok: true, text: async () => text }));
  for (const next of [IPC, quiet, cut]) {
    text = next;
    await bassinLog._readForTest();
    assert.equal(bassinLog.current(), 'ipc');
  }
  // Twenty whole lines before it and no IPC line among them: it is ZMQ.
  text = ('[x] Pool:{}\n'.repeat(1500) + ZMQ).slice(-16384);
  await bassinLog._readForTest();
  assert.equal(bassinLog.current(), 'zmq');
});

test('asks at most every five minutes', async () => {
  let n = 0;
  bassinLog._setFetchForTest(async () => { n += 1; return { ok: true, text: async () => ZMQ }; });
  bassinLog.current();
  await new Promise((r) => setImmediate(r));
  bassinLog.current();
  bassinLog.current();
  await new Promise((r) => setImmediate(r));
  assert.equal(n, 1);
  assert.equal(bassinLog.current(), 'zmq');
});
