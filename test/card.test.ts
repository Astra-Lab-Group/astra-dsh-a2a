/** The card's constellation extension: pre-provisioned team facts ride the
 * formal A2A extension slot; peers that do not know the URI ignore it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCard, CONSTELLATION_EXTENSION_URI } from '../lib/card.js';

const base = {
  name: 'executor-hc01',
  description: 'Astra executor on HomeCentre01',
  version: '0.2.2-alpha.2',
  advertiseUrl: 'http://127.0.0.1:9911',
  endpointPath: '/a2a/rpc',
};

test('the card carries the team facts as a formal extension when the record exists', () => {
  const card = buildAgentCard({ ...base, constellation: { role: 'executor', owner: 'iris', host: 'HomeCentre01' } });
  assert.equal(card.capabilities.extensions?.length, 1);
  assert.equal(card.capabilities.extensions?.[0]?.uri, CONSTELLATION_EXTENSION_URI);
  assert.match(card.capabilities.extensions?.[0]?.description ?? '', /role executor/);
  assert.match(card.capabilities.extensions?.[0]?.description ?? '', /owner iris/);
  assert.match(card.capabilities.extensions?.[0]?.description ?? '', /device HomeCentre01/);
});

test('the card ships without extensions when the constellation service is absent', () => {
  const card = buildAgentCard(base);
  assert.equal(card.capabilities.extensions?.length, 0);
});
