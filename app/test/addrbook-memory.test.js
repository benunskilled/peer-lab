'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_LEVEL = 'error';

const rpc = require('../src/lib/rpc');
const addrbook = require('../src/lib/peer-rotation/addrbook');

test('Core\'s address book leaves memory when stale or no longer wanted (06.12.2026)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked = 0;
  t.mock.method(rpc, 'call', async () => {
    asked += 1;
    return { tried: { a: { address: '203.0.113.10', port: 8333, network: 'ipv4', services: '0000000000000409', time: 1 } }, new: {} };
  });
  addrbook.resetForTests();

  const now = Date.now();
  assert.equal((await addrbook.bookEntries(now)).length, 1);
  await addrbook.bookEntries(now + 1000);
  assert.equal(asked, 1, 'kept while fresh');

  t.mock.timers.tick(6 * 60 * 60 * 1000);
  await addrbook.bookEntries(now + 2000);
  assert.equal(asked, 2, 'dropped once stale, even with nobody asking');

  addrbook.forgetBook();
  await addrbook.bookEntries(now + 3000);
  assert.equal(asked, 3, 'dropped when Slot Fill no longer needs it');
  addrbook.resetForTests();
});
