// Demo walk-through: a Jira admin acting for the order's people, only while demo mode is on.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakes } from './fakes.js';

const f = makeFakes();
mock.module('@forge/kvs', { namedExports: { kvs: f.kvs, WhereConditions: f.WhereConditions } });
mock.module('@forge/api', { defaultExport: f.api, namedExports: { route: f.route } });
class FakeResolver { constructor() { this.d = {}; } define(k, fn) { this.d[k] = fn; } getDefinitions() { return this.d; } }
mock.module('@forge/resolver', { defaultExport: FakeResolver });
const svc = await import('../src/service.js');
const index = await import('../src/index.js');
const P = index.handler;

const K = 'PO-1';
const ctx = (accountId = 'B') => ({ accountId, extension: { issue: { key: K } } });
const call = (name, payload = {}, who = 'B') => P[name]({ context: ctx(who), payload });
const order = { supplier: 'S', receiver: 'R', rep: 'P', item: 'Bags of rice', qty: '20', unitPrice: '10.00', currency: 'USD', holdHours: 2 / 60 };
const realAsApp = f.api.asApp; const realAsUser = f.api.asUser;
beforeEach(() => { f.store.clear(); f.calls.length = 0; f.files.clear(); f.props.clear(); f.api.asApp = realAsApp; f.api.asUser = realAsUser; });

async function walkThrough() {
  await svc.setDemoMode('B', true);
  assert.equal((await call('setup', order)).ok, true);
  assert.equal((await call('verifySupplier', { actAs: 'finance', name: 'Rice Ltd' })).ok, true);
  assert.equal((await call('count', { actAs: 'receiver', qty: 20 })).ok, true);
  assert.equal((await call('count', { actAs: 'rep', qty: 20 })).ok, true);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'invoice' }]);
  assert.equal((await call('recordInvoice', { attachmentId: '10', amount: '200.00', invoiceNumber: 'INV-1' })).ok, true);
  assert.equal((await call('approve', { actAs: 'supplier' })).ok, true);
  assert.equal((await call('setPayout', { actAs: 'supplier', account: '0123456789' })).ok, true);
  assert.equal((await call('confirmCallback')).ok, true);
  const rec = f.store.get('supplier:S'); rec.payout.setAt -= 3 * 60_000; f.store.set('supplier:S', rec);
}

test('demo: one admin walks the whole order through and it clears, every acted step tagged in the trail', async () => {
  await walkThrough();
  const r = await call('requestPayment');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision.verdict, 'CLEARED');
  const trail = (await svc.fullLog(K)).entries.map((e) => e.what);
  for (const who of ['finance', 'the receiver', 'the supplier’s rep', 'the supplier']) {
    assert.ok(trail.some((t) => t.includes(`(demo: a Jira admin acting as ${who})`)), who);
  }
});

test('demo: once demo mode is off, a demo walk-through is held and its supplier is no longer verified', async () => {
  await walkThrough();
  await svc.setDemoMode('B', false);
  const r = await call('requestPayment');
  assert.equal(r.decision.verdict, 'HELD');
  assert.ok(r.decision.reasons.includes('DEMO_ONLY'));
  assert.ok(r.decision.reasons.includes('SUPPLIER_NOT_VERIFIED'));
});

test('demo: acting for others is refused when demo mode is off', async () => {
  await call('setup', { ...order, holdHours: 24 });
  const r = await call('count', { actAs: 'receiver', qty: 20 });
  assert.equal(r.ok, false);
  assert.match(r.error, /only works while demo mode is on/);
});

test('demo: acting for others is refused for someone who is not a Jira admin', async () => {
  await svc.setDemoMode('B', true);
  await call('setup', order);
  f.api.asUser = () => ({ requestJira: async (url, init) => (/mypermissions/.test(url) ? { ok: true, status: 200, json: async () => ({ permissions: { ADMINISTER: { havePermission: false } } }) } : realAsUser().requestJira(url, init)) });
  const r = await call('approve', { actAs: 'supplier' });
  assert.equal(r.ok, false);
  assert.match(r.error, /Only a Jira admin/);
});

test('demo: the demo finance approver is not an approver outside demo mode', async () => {
  await call('setup', { ...order, holdHours: 24 });
  await assert.rejects(svc.verifySupplier(K, svc.DEMO_FINANCE, 'Rice Ltd'), /Only a finance approver/);
});

test('demo: setting up always uses the signed-in person, even if a role is picked', async () => {
  await svc.setDemoMode('B', true);
  await call('setup', { ...order, actAs: 'supplier' });
  assert.equal(f.store.get(`po:${K}`).buyer, 'B');
});
