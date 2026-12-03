'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// The Bitcoin Node app's IPC switch comes in as APP_BITCOIN_IPC_ENABLED; a
// pool app that takes its work over IPC then gets no blockmintxfee advice.
function load(env) {
  const saved = { ...process.env };
  delete process.env.BITCOIN_IPC_ENABLED;
  delete process.env.APP_BITCOIN_IPC_ENABLED;
  Object.assign(process.env, env);
  delete require.cache[require.resolve('../src/lib/config')];
  try {
    return require('../src/lib/config');
  } finally {
    process.env = saved;
    delete require.cache[require.resolve('../src/lib/config')];
  }
}

test('IPC is off unless the Bitcoin Node app says so', () => {
  assert.equal(load({}).bitcoin.ipc, false);
  assert.equal(load({ APP_BITCOIN_IPC_ENABLED: 'false' }).bitcoin.ipc, false);
  assert.equal(load({ APP_BITCOIN_IPC_ENABLED: 'true' }).bitcoin.ipc, true);
});

test('only Bassin is known to take its work over IPC', () => {
  const { LOCAL_POOLS } = require('../src/lib/local-pools');
  assert.deepEqual(LOCAL_POOLS.filter((p) => p.ipc).map((p) => p.key), ['bassin']);
});
