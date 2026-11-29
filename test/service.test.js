// Service tests (A13): service.js against in-memory Forge storage and a stubbed Jira.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakes, passSupplierChecks } from './fakes.js';

const f = makeFakes();
mock.module('@forge/kvs', { namedExports: { kvs: f.kvs, WhereConditions: f.WhereConditions } });
mock.module('@forge/api', { defaultExport: f.api, namedExports: { route: f.route } });
const svc = await import('../src/service.js');

const K = 'PO-1';
const order = { supplier: 'S', receiver: 'R', rep: 'P', item: 'Bags of rice', qty: '20', unitPrice: '10.00', currency: 'USD', holdHours: 24 };

beforeEach(() => { f.store.clear(); f.calls.length = 0; f.files.clear(); f.props.clear(); });

async function readyToPay() {
  await svc.setup(K, 'B', order);
  await svc.submitCount(K, 'R', 20);
  await svc.submitCount(K, 'P', 20);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'invoice 200.00' }]);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` });
  await svc.approveInvoice(K, 'S');
  await passSupplierChecks(f, svc, K);
}

test('A3: two counts sealed at the same moment are both kept', async () => {
  await svc.setup(K, 'B', order);
  await Promise.all([svc.submitCount(K, 'R', 20), svc.submitCount(K, 'P', 20)]);
  const po = await svc.load(K);
  assert.equal(po.counts.receiver.qty, 20);
  assert.equal(po.counts.rep.qty, 20);
});

test('A3: two payment requests at the same moment clear exactly once', async () => {
  await readyToPay();
  const [a, b] = await Promise.all([svc.requestPayment(K, 'B'), svc.requestPayment(K, 'B')]);
  assert.deepEqual([a.verdict, b.verdict].sort(), ['CLEARED', 'HELD']);
  assert.deepEqual((a.verdict === 'HELD' ? a : b).reasons, ['ALREADY_PAID']);
  assert.equal(f.calls.filter((c) => c.method === 'PUT' && !/\/properties\//.test(c.url)).length, 1, 'one label write');
});

test('A3: the lock is released after a change, even one that fails', async () => {
  await svc.setup(K, 'B', order);
  await assert.rejects(svc.submitCount(K, 'X', 20), /Only the named receiver/);
  assert.equal(f.store.has(`lock:${K}`), false);
});

test('A1: a zero invoice cannot be recorded', async () => {
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'x' }]);
  await assert.rejects(svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '0', invoiceNumber: `INV-${'10'}` }), /above zero/);
});

test('A4: a 2-minute hold is refused unless a Jira admin turned on demo mode', async () => {
  await assert.rejects(svc.setup(K, 'B', { ...order, holdHours: 2 / 60 }), /at least 24 hours/);
  await svc.setDemoMode('ADMIN', true);
  await svc.setup(K, 'B', { ...order, holdHours: 2 / 60 });
  assert.equal((await svc.load(K)).holdHours, 2 / 60);
});

test('A10: if Jira refuses the comment after payment, the payment still reads as cleared', async () => {
  await readyToPay();
  const real = f.api.asApp;
  f.api.asApp = () => ({ requestJira: async (url, init) => { if (init?.method === 'POST') throw new Error('Jira is down'); return real().requestJira(url, init); } });
  try {
    const d = await svc.requestPayment(K, 'B');
    assert.equal(d.verdict, 'CLEARED');
    assert.match(d.note, /comment could not be added/);
    assert.ok((await svc.load(K)).paid);
  } finally { f.api.asApp = real; }
});

test('duplicate: the same invoice file on a second order is held', async () => {
  await readyToPay();
  await svc.requestPayment(K, 'B');
  await svc.setup('PO-2', 'B', order);
  f.files.set('PO-2', [{ id: '11', filename: 'copy.pdf', bytes: 'invoice 200.00' }]);
  await svc.recordInvoice('PO-2', 'B', { attachmentId: '11', amount: '200.00', invoiceNumber: `INV-${'11'}` });
  assert.equal((await svc.load('PO-2')).duplicate.sameFile, K);
});

// ---------- A6: who may record, claim on approval, withdraw, admin release ----------

test('A6: the supplier’s rep cannot record the invoice', async () => {
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'x' }]);
  await assert.rejects(svc.recordInvoice(K, 'P', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` }), /Only the buyer, the receiver or the supplier/);
  await svc.recordInvoice(K, 'R', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` });
});

test('A6: recording a copy does not lock the real order out; only an approval claims the file', async () => {
  await svc.setup('PO-9', 'B', order); // a stray order records a copy first
  f.files.set('PO-9', [{ id: '90', filename: 'copy.pdf', bytes: 'the invoice' }]);
  await svc.recordInvoice('PO-9', 'B', { attachmentId: '90', amount: '200.00', invoiceNumber: `INV-${'90'}` });
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'the invoice' }]);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` });
  assert.equal((await svc.load(K)).duplicate.sameFile, null);
  await svc.approveInvoice(K, 'S');
  await assert.rejects(svc.approveInvoice('PO-9', 'S'), /already approved on PO-1/);
});

test('A6: the buyer can withdraw an invoice before approval, not after', async () => {
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'x' }]);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` });
  await assert.rejects(svc.withdrawInvoice(K, 'R'), /Only the buyer/);
  await svc.withdrawInvoice(K, 'B');
  assert.equal((await svc.load(K)).invoice, null);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` });
  await svc.approveInvoice(K, 'S');
  await assert.rejects(svc.withdrawInvoice(K, 'B'), /already approved/);
});

test('A6: an admin can release a file held by an unpaid order, never one already paid', async () => {
  await svc.setup('PO-9', 'B', order);
  f.files.set('PO-9', [{ id: '90', filename: 'copy.pdf', bytes: 'the invoice' }]);
  await svc.recordInvoice('PO-9', 'B', { attachmentId: '90', amount: '200.00', invoiceNumber: `INV-${'90'}` });
  await svc.approveInvoice('PO-9', 'S');
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'inv.pdf', bytes: 'the invoice' }]);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: `INV-${'10'}` });
  assert.equal((await svc.load(K)).duplicate.sameFile, 'PO-9');
  await svc.releaseClaim(K, 'ADMIN');
  assert.equal((await svc.load('PO-9')).invoice, null);
  assert.equal((await svc.load('PO-9')).supplierApproval, null);
  assert.equal((await svc.load(K)).duplicate.sameFile, null);
  await svc.approveInvoice(K, 'S');

  f.store.clear(); f.files.clear();
  await readyToPay(); // PO-1 is paid with its own invoice; a copy on PO-5 cannot release it
  await svc.requestPayment(K, 'B');
  await svc.setup('PO-5', 'B', order);
  f.files.set('PO-5', [{ id: '55', filename: 'again.pdf', bytes: 'invoice 200.00' }]);
  await svc.recordInvoice('PO-5', 'B', { attachmentId: '55', amount: '200.00', invoiceNumber: `INV-${'55'}` });
  await assert.rejects(svc.releaseClaim('PO-5', 'ADMIN'), /already paid/);
});

// ---------- A2/F2: supplier register, one payout per supplier, callback ----------

test('A2: the buyer cannot verify its own supplier, and nor can the supplier or its rep', async () => {
  await svc.setup(K, 'B', order);
  await svc.setApprovers('ADMIN', ['B', 'S', 'P', 'F']);
  for (const who of ['B', 'S', 'P']) await assert.rejects(svc.verifySupplier(K, who, 'Rice Ltd'), /cannot verify/);
  await assert.rejects(svc.verifySupplier(K, 'R', 'Rice Ltd'), /Only a finance approver/);
  await svc.verifySupplier(K, 'F', 'Rice Ltd');
  assert.equal(f.store.get('supplier:S').verifiedBy, 'F');
});

test('A2: a supplier verified by someone who later turns out to be this order’s buyer does not count', async () => {
  f.store.set('supplier:S', { name: 'Rice Ltd', verifiedBy: 'B', verifiedAt: Date.now(), orders: [] });
  await svc.setup(K, 'B', order);
  assert.equal((await svc.viewOf(K, 'B')).supplierCheck.verified, false);
});

test('F2: everything else passing, an unverified supplier is held', async () => {
  await readyToPay();
  const rec = f.store.get('supplier:S'); rec.verifiedAt = null; f.store.set('supplier:S', rec);
  assert.deepEqual((await svc.requestPayment(K, 'B')).reasons, ['SUPPLIER_NOT_VERIFIED']);
});

test('F2: a bank change on one order restarts the hold and needs a new callback on all that supplier’s unpaid orders', async () => {
  await readyToPay(); // PO-1 ready to pay, supplier verified, callback done, hold passed
  await svc.setup('PO-2', 'B', order);
  f.calls.length = 0;
  await svc.setPayout('PO-2', 'S', '9999888877'); // new account, set from another order
  const d = await svc.requestPayment(K, 'B');
  assert.deepEqual(d.reasons, ['PAYOUT_IN_HOLD', 'CALLBACK_NOT_CONFIRMED']);
  const warned = f.calls.filter((c) => c.method === 'POST' && /\/comment$/.test(c.url)).map((c) => c.url);
  assert.ok(warned.some((u) => u.includes('PO-1')) && warned.some((u) => u.includes('PO-2')));
  await assert.rejects(svc.setPayout(K, 'S', '9999888877'), /already this supplier’s payout account/);
});

test('F2: only the buyer or a finance approver confirms a callback, never the supplier or its rep', async () => {
  await svc.setup(K, 'B', order);
  await svc.setApprovers('ADMIN', ['F']);
  await svc.setPayout(K, 'S', '0123456789');
  for (const who of ['S', 'P', 'R']) await assert.rejects(svc.confirmCallback(K, who));
  await svc.confirmCallback(K, 'F');
  await assert.rejects(svc.confirmCallback(K, 'B'), /already confirmed/);
});

test('F2: admins can list the register and take back a verification', async () => {
  await readyToPay();
  const list = await svc.listSuppliers();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Rice Ltd');
  assert.equal(list[0].payout.account, '…6789');
  await svc.unverifySupplier('ADMIN', 'S');
  assert.equal((await svc.viewOf(K, 'B')).supplierCheck.verified, false);
});

// ---------- A5: invoice number ----------

test('A5: the same invoice re-scanned (new bytes) with the same number is caught: "INV-0042" and "inv 0042"', async () => {
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'scan1.pdf', bytes: 'first scan' }]);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: 'INV-0042' });
  await svc.approveInvoice(K, 'S');
  await svc.setup('PO-2', 'B', order);
  f.files.set('PO-2', [{ id: '11', filename: 'scan2.pdf', bytes: 'second scan, different bytes' }]);
  await svc.recordInvoice('PO-2', 'B', { attachmentId: '11', amount: '200.00', invoiceNumber: 'inv 0042' });
  const po2 = await svc.load('PO-2');
  assert.equal(po2.duplicate.sameFile, K);
  assert.equal(po2.duplicate.sameKind, 'number');
  await assert.rejects(svc.approveInvoice('PO-2', 'S'), /Invoice number INV0042 from this supplier is already approved on PO-1/);
  assert.ok((await svc.requestPayment('PO-2', 'B')).reasons.includes('DUPLICATE_INVOICE'));
});

test('A5: a failed approval gives back the file claim it had already taken', async () => {
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'a.pdf', bytes: 'invoice A' }]);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: 'N-1' });
  await svc.approveInvoice(K, 'S');
  await svc.setup('PO-2', 'B', order);
  f.files.set('PO-2', [{ id: '11', filename: 'b.pdf', bytes: 'invoice B' }]);
  await svc.recordInvoice('PO-2', 'B', { attachmentId: '11', amount: '200.00', invoiceNumber: 'N-1' });
  await assert.rejects(svc.approveInvoice('PO-2', 'S'));
  const fileKey = [...f.store.keys()].find((k) => k.startsWith('inv:') && f.store.get(k) === 'PO-2');
  assert.equal(fileKey, undefined, 'PO-2 must not keep a claim on its file');
});

test('A5: an invoice number is required', async () => {
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'a.pdf', bytes: 'x' }]);
  await assert.rejects(svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: ' - ' }), /invoice number/);
});

// ---------- A9: same-named files, deleted file ----------

test('A9: two attachments with the same name: recording by name is refused and asks for the ID', async () => {
  await svc.setup(K, 'B', order);
  f.files.set(K, [{ id: '10', filename: 'invoice.pdf', bytes: 'real' }, { id: '12', filename: 'invoice.pdf', bytes: 'fake' }]);
  await assert.rejects(svc.recordInvoice(K, 'B', { filename: 'invoice.pdf', amount: '200.00', invoiceNumber: 'N-1' }), /2 attachments .*\(10 or 12\)/);
  await svc.recordInvoice(K, 'B', { attachmentId: '10', amount: '200.00', invoiceNumber: 'N-1' });
});

test('A9: if the recorded invoice file is deleted, payment is held', async () => {
  await readyToPay();
  f.files.set(K, []); // someone deleted the attachment
  assert.deepEqual((await svc.requestPayment(K, 'B')).reasons, ['INVOICE_FILE_MISSING']);
});

// ---------- A7: full trail, rate limit, no comment flood ----------

test('A7: 60 requests: the first entry is still readable, one comment, and the same person is slowed down', async () => {
  await svc.setup(K, 'B', order);
  f.calls.length = 0;
  let refused = 0;
  for (let i = 0; i < 60; i++) {
    const po = f.store.get(`po:${K}`); po.asks = {}; f.store.set(`po:${K}`, po); // 60 different minutes
    await svc.requestPayment(K, 'B', `try ${i}`);
  }
  try { await svc.requestPayment(K, 'B', 'again'); } catch (e) { refused += /less than a minute/.test(e.message); }
  assert.equal(refused, 1);
  const held = f.calls.filter((c) => c.method === 'POST' && /\/comment$/.test(c.url) && JSON.parse(c.body).body.content[0].content[0].text === 'Clear to Pay: HELD');
  assert.equal(held.length, 1);
  const all = [];
  let cursor;
  do { const page = await svc.fullLog(K, cursor); all.push(...page.entries); cursor = page.nextCursor; } while (cursor);
  assert.ok(all.length >= 61);
  assert.match(all[all.length - 1].what, /Order set up/);
  assert.ok(new Date(all[0].at) >= new Date(all[all.length - 1].at), 'newest first');
});

test('A7: asking about an order that is already paid writes nothing', async () => {
  await readyToPay();
  await svc.requestPayment(K, 'B');
  const before = [...f.store.keys()].filter((k) => k.startsWith(`log:${K}:`)).length;
  f.calls.length = 0;
  const d = await svc.requestPayment(K, 'B');
  assert.ok(d.paidAt);
  assert.equal([...f.store.keys()].filter((k) => k.startsWith(`log:${K}:`)).length, before);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
});

// ---------- F5: searchable property and the Money on hold dashboard ----------

test('F5: every change refreshes the issue’s search property', async () => {
  await svc.setup(K, 'B', order);
  assert.equal(f.props.get(K).verdict, 'HELD');
  assert.equal(f.props.get(K).amount, 200);
  assert.ok(f.props.get(K).reasons.includes('COUNTS_MISSING'));
});

test('F5: the dashboard totals held, ready and paid money, counts hold reasons and duplicates', async () => {
  await readyToPay(); // PO-1 ready
  await svc.syncProperty(K);
  assert.equal(f.props.get(K).verdict, 'READY');
  await svc.setup('PO-2', 'B', { ...order, qty: '5' }); // 50.00 held
  await svc.setup('PO-3', 'B', order); // 200.00 held
  await svc.requestPayment(K, 'B'); // PO-1 paid
  const d = await svc.dashboard();
  assert.deepEqual(d.counts, { HELD: 2, READY: 0, PAID: 1 });
  assert.deepEqual(d.totals.USD, { HELD: '250.00', READY: '0.00', PAID: '200.00' });
  assert.equal(d.reasons.find((r) => r.code === 'COUNTS_MISSING').n, 2);
  assert.equal(d.orders.find((o) => o.key === 'PO-2').reasonsText.includes('gate counts'), true);
});

test('F5: cancelling an order removes it from the dashboard', async () => {
  await svc.setup(K, 'B', order);
  await svc.cancelOrder(K, 'B');
  assert.equal(f.props.has(K), false);
});

test('F5: an admin can rebuild the search entries for older orders', async () => {
  await svc.setup(K, 'B', order);
  f.props.clear();
  assert.equal(await svc.syncAll(), 1);
  assert.equal(f.props.get(K).verdict, 'HELD');
});
