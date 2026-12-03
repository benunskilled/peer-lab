'use strict';

// One database per Bitcoin network; mainnet keeps its old name (R-0312-02 0C).
const test = require('node:test');
const assert = require('node:assert/strict');
const { dbName } = require('../src/lib/config');

test('each network has its own database file, mainnet the one it always had', () => {
  assert.equal(dbName('mainnet'), 'peerlab.db');
  assert.equal(dbName('testnet4'), 'peerlab-testnet4.db');
  assert.equal(dbName('signet'), 'peerlab-signet.db');
  assert.equal(dbName('../x'), 'peerlab-other.db');
});
