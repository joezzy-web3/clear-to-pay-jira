// F1: the Jira workflow validator.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakes, passSupplierChecks } from './fakes.js';

const f = makeFakes();
mock.module('@forge/kvs', { namedExports: { kvs: f.kvs, WhereConditions: f.WhereConditions } });
mock.module('@forge/api', { defaultExport: f.api, namedExports: { route: f.route } });
class FakeResolver { constructor() { this.d = {}; } define(k, fn) { this.d[k] = fn; } getDefinitions() { return this.d; } }
mock.module('@forge/resolver', { defaultExport: FakeResolver });
const svc = await import('../src/service.js');
const { validate } = await import('../src/index.js');

const K = 'PO-1';
const order = { supplier: 'S', receiver: 'R', rep: 'P', item: 'Bags of rice', qty: '20', unitPrice: '10.00', currency: 'USD', holdHours: 24 };
const move = (key) => validate({ issue: { key }, transition: { from: { id: '1' }, to: { id: '3' } } });
beforeEach(() => { f.store.clear(); f.calls.length = 0; f.files.clear(); });

test('F1: a work item with no Clear to Pay order moves freely', async () => {
  assert.deepEqual(await move('PO-77'), { result: true });
});

test('F1: an order that is not cleared cannot move, and Jira is told why', async () => {
  await svc.setup(K, 'B', order);
  const r = await move(K);
  assert.equal(r.result, false);
  assert.match(r.errorMessage, /PO-1 is not cleared to pay yet/);
  assert.match(r.errorMessage, /Still needed: gate counts, invoice, supplier approval, supplier verified by finance, payout account\./);
});

test('F1: a paid order moves', async () => {
  await svc.setup(K, 'B', order);
  await svc.submitCount(K, 'R', 20);
  await svc.submitCount(K, 'P', 20);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'invoice' }]);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` });
  await svc.approveInvoice(K, 'S');
  await passSupplierChecks(f, svc, K);
  assert.equal((await svc.requestPayment(K, 'B')).verdict, 'CLEARED');
  assert.deepEqual(await move(K), { result: true });
});

test('F1: if storage fails, the order stays put rather than slipping through', async () => {
  const get = f.kvs.get;
  f.kvs.get = async () => { throw new Error('storage down'); };
  try {
    const r = await move(K);
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /could not check/);
  } finally { f.kvs.get = get; }
});
