'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { noteSequence } = require('../src/lib/hashblock-subscriber');

// Core's 4-byte little-endian counter after each hashblock (doc/zmq.md).
const seq = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

test('a skipped number is counted as missed announcements; a restart is not', () => {
  const said = [];
  const logger = { warn: (m, x) => said.push(['warn', x]), info: (m, x) => said.push(['info', x]) };
  const state = { lastSeq: null, missed: 0 };
  for (const n of [5, 6, 9]) noteSequence(state, seq(n), 'h', logger);
  assert.equal(state.missed, 2);
  noteSequence(state, seq(0), 'h', logger);
  assert.equal(state.missed, 2, 'Core started over: nothing missed');
  noteSequence(state, null, 'h', logger);
  assert.equal(state.lastSeq, 0, 'no counter frame: nothing changes');
  assert.deepEqual(said.map(([k]) => k), ['warn', 'info']);
});
