// Everything that reads or changes a purchase order goes through here: the issue panel
// (resolver) and the Rovo agent / MCP actions share it, so they follow exactly the same rules.
// Orders live in Forge storage under the issue key; every decision is also written to the issue.
import * as forgeApi from '@forge/api';
const { route } = forgeApi;
const api = forgeApi.default?.asUser ? forgeApi.default : forgeApi.default?.default ?? forgeApi;
import { kvs, WhereConditions } from '@forge/kvs';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

// ---------- demo mode: a Jira admin acting for others ----------
// Set by the resolver around one action. Every audit entry written during it is tagged, and the
// order or supplier record it touched is marked, so demo work never counts once demo mode is off.
export const demoActor = new AsyncLocalStorage();
export const DEMO_FINANCE = 'demo-finance-approver';
const ACTING_AS = { receiver: 'the receiver', rep: 'the supplier’s rep', supplier: 'the supplier', finance: 'finance', buyer: 'the buyer' };
const inDemo = () => Boolean(demoActor.getStore());
import { decide, checkSetup, checkBuyer, visibleCounts, roleOf, explain, toMinor, fromMinor, expectedAmount, holdEndsAt, countedQty, holdText, overDelivered, quoteData, MIN_HOLD_HOURS, shortReasons } from './rules.js';

const KEY = (issueKey) => `po:${issueKey}`;
const RECENT_LOG = 20; // kept on the order for the panel; the full trail lives under log:<issueKey>:… keys
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

export class UserError extends Error {}
const fail = (m) => { throw new UserError(m); };

export function checkIssueKey(k) {
  const key = String(k ?? '').trim().toUpperCase();
  if (!ISSUE_KEY.test(key)) fail('Give a Jira issue key like PO-12.');
  return key;
}

export const load = (issueKey) => kvs.get(KEY(issueKey));
// A7: every audit entry is also written under its own key, newest first, and never truncated.
// Newest first: the time is inverted, then a counter breaks ties within one millisecond.
let logSeq = 0;
const LOGKEY = (issueKey, at) => `log:${issueKey}:${String(9_000_000_000_000_000 - at).padStart(16, '0')}:${String(999_999 - (logSeq++ % 1_000_000)).padStart(6, '0')}:${randomUUID().slice(0, 6)}`;
const pendingLogs = new WeakMap();
const save = async (issueKey, po) => {
  await kvs.set(KEY(issueKey), po);
  const pend = pendingLogs.get(po) ?? [];
  pendingLogs.delete(po);
  for (const e of pend) { try { await kvs.set(LOGKEY(issueKey, e.at), e); } catch { /* the recent copy is on the order */ } }
};
/** The complete audit trail of an order, newest first, a page at a time. */
export async function fullLog(issueKey, cursor) {
  let q = kvs.query().where('key', WhereConditions.beginsWith(`log:${issueKey}:`)).limit(50);
  if (cursor) q = q.cursor(cursor);
  const res = await q.getMany();
  return { entries: (res.results ?? []).map((r) => r.value), nextCursor: res.nextCursor ?? null };
}

// ---------- one change at a time per order ----------
// Forge storage has no compare-and-set on plain keys, but it can refuse to create a key that
// exists. A short-lived lock key per order makes every change load -> check -> save in turn,
// so two counts at once both land, and two payment requests at once cannot both clear.
const LOCK = (issueKey) => `lock:${issueKey}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The lock records who holds it and until when. Forge may keep an expired key for up to 48 h,
// and that key still blocks FAIL_IF_EXISTS, so the expiry is read from the value, not left to storage.
const LOCK_MS = 30_000;
const lockUntil = (v) => (v && typeof v === 'object' ? v.until : typeof v === 'number' ? v + LOCK_MS : 0);
export async function withLock(name, fn, { tries = 40, waitMs = 100 } = {}) {
  const key = LOCK(name);
  const mine = { owner: randomUUID(), until: 0 };
  for (let i = 0; i < tries; i++) {
    mine.until = Date.now() + LOCK_MS;
    try {
      await kvs.set(key, mine, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 60, unit: 'SECONDS' } });
    } catch {
      // Taken, or a storage hiccup. A lock past its time is left by a call that died: take it over.
      const held = await kvs.get(key).catch(() => undefined);
      if (held !== undefined && lockUntil(held) < Date.now()) await kvs.delete(key).catch(() => {});
      await sleep(waitMs + Math.floor(Math.random() * waitMs));
      continue;
    }
    try { return await fn(); } finally {
      // Remove the lock only if it is still ours; a slow change must not free someone else's lock.
      // A failed release never turns a finished change into an error; the lock expires by its time.
      try { if ((await kvs.get(key))?.owner === mine.owner) await kvs.delete(key); } catch { /* expires */ }
    }
  }
  fail('Someone else is changing this order right now. Try again in a moment.');
}

// ---------- supplier register (A2/F2) ----------
// One record per supplier: who finance verified it as, and its one payout account.
// supplier:<accountId> = { name, verifiedBy, verifiedAt, payout: { account, digest, setAt, callback }, orders: [issueKeys] }
const SUPPLIER = (id) => `supplier:${id}`;
export const getSupplier = async (id) => (id ? (await kvs.get(SUPPLIER(id))) ?? null : null);
const saveSupplier = (id, rec) => kvs.set(SUPPLIER(id), rec);

/** The order as the rules see it: its supplier's verification and payout come from the register. */
export function compose(po, rec, settings) {
  if (!po) return po;
  const demoOn = Boolean(settings?.demoMode);
  const demoVerify = Boolean(rec?.verifiedDemo || rec?.verifiedBy === DEMO_FINANCE);
  const verified = Boolean(rec?.verifiedAt && ![po.buyer, po.supplier, po.rep].includes(rec.verifiedBy) && (!demoVerify || demoOn));
  return {
    ...po,
    payout: rec?.payout ?? po.payout ?? null,
    supplierCheck: { verified, name: rec?.name ?? null, by: rec?.verifiedBy ?? null, at: rec?.verifiedAt ?? null, demo: demoVerify },
    demoTaint: Boolean(po.demoActs || demoVerify || rec?.payout?.demo || rec?.payout?.callback?.demo),
    demoModeOn: demoOn,
  };
}
/** Everything the rules need for one order: register, demo-mode setting, then the order itself. */
export async function evaluated(po, settings) {
  if (!po) return po;
  const s = settings ?? (await getSettings());
  return effective(compose(po, await getSupplier(po.supplier), s), s);
}

// ---------- site settings ----------
const SETTINGS = 'settings';
export const getSettings = async () => ({ demoMode: false, approvers: [], ...((await kvs.get(SETTINGS)) ?? {}) });
const isApprover = (settings, accountId) => Boolean(accountId && (settings.approvers?.includes(accountId) || (settings.demoMode && accountId === DEMO_FINANCE)));

/** Finance approvers verify suppliers and confirm bank-detail callbacks. Jira admins choose them. */
export async function setApprovers(accountId, list) {
  if (!(await isJiraAdmin())) fail('Only a Jira admin can choose finance approvers.');
  const approvers = [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x.trim() && x.length <= 128))].slice(0, 25);
  const next = { ...(await getSettings()), approvers, approversBy: accountId, approversAt: Date.now() };
  await kvs.set(SETTINGS, next);
  return next;
}

/** Jira admins: every supplier in the register (newest first is not guaranteed; storage lists by key). */
export async function listSuppliers() {
  if (!(await isJiraAdmin())) fail('Only a Jira admin can see the supplier register.');
  const out = [];
  let cursor;
  for (let page = 0; page < 10; page++) {
    let q = kvs.query().where('key', WhereConditions.beginsWith('supplier:')).limit(50);
    if (cursor) q = q.cursor(cursor);
    const res = await q.getMany();
    for (const { key, value } of res.results ?? []) {
      out.push({ accountId: key.slice('supplier:'.length), name: value.name ?? null, verifiedBy: value.verifiedBy ?? null, verifiedAt: value.verifiedAt ?? null,
        payout: value.payout ? { account: value.payout.account, setAt: value.payout.setAt, callback: Boolean(value.payout.callback) } : null, orders: (value.orders ?? []).length });
    }
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return out;
}

/** Jira admins: take back a supplier's verification. Its orders are held until finance verifies it again. */
export async function unverifySupplier(adminId, supplierId) {
  if (!(await isJiraAdmin())) fail('Only a Jira admin can remove a supplier’s verification.');
  return withLock(`sup:${supplierId}`, async () => {
    const rec = await getSupplier(supplierId) ?? fail('That supplier is not in the register.');
    rec.verifiedBy = null; rec.verifiedAt = null; rec.unverifiedBy = adminId; rec.unverifiedAt = Date.now();
    await saveSupplier(supplierId, rec);
    return rec;
  });
}
export async function isJiraAdmin() {
  const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  return res.ok && Boolean((await res.json()).permissions?.ADMINISTER?.havePermission);
}
/** Demo mode allows payout holds under a day, for testing only. Jira admins only. */
export async function setDemoMode(accountId, on) {
  if (!(await isJiraAdmin())) fail('Only a Jira admin can change demo mode.');
  const next = { ...(await getSettings()), demoMode: Boolean(on), demoModeBy: accountId, demoModeAt: Date.now() };
  await kvs.set(SETTINGS, next);
  return next;
}

// ---------- duplicate-invoice index (across all orders) ----------
// inv:<sha256>               -> the issue that holds that exact invoice file
// paid:<supplier>:<amount>   -> recent payments to that supplier for that amount
const INV = (sha) => `inv:${sha}`;       // the order whose supplier APPROVED this exact file (the claim)
const SEEN = (sha) => `seen:${sha}`;     // orders that recorded this file, approved or not (an early warning only)
// A5: the same invoice re-scanned or re-exported has new bytes, so the supplier's invoice number is claimed too.
export const normInvoiceNo = (n) => String(n ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const INVNO = (supplier, no) => `invno:${supplier}:${no}`;
const SEENNO = (supplier, no) => `seenno:${supplier}:${no}`;
const claimKeysOf = (po) => (po?.invoice ? [[INV(po.invoice.sha256), 'file'], ...(po.invoice.number ? [[INVNO(po.supplier, po.invoice.number), 'number']] : [])] : []);
const seenKeysOf = (po) => (po?.invoice ? [SEEN(po.invoice.sha256), ...(po.invoice.number ? [SEENNO(po.supplier, po.invoice.number)] : [])] : []);
const PAID = (supplier, amountMinor) => `paid:${supplier}:${amountMinor}`;
const SIMILAR_DAYS = 30;

async function findDuplicates(issueKey, po, now = Date.now()) {
  if (!po.invoice) return null;
  let sameFile = null; let sameKind = null;
  for (const [k, kind] of claimKeysOf(po)) {
    const owner = await kvs.get(k);
    if (owner && owner !== issueKey) { sameFile = owner; sameKind = kind; break; }
  }
  const recent = (await kvs.get(PAID(po.supplier, po.invoice.amountMinor))) ?? [];
  const similar = recent.filter((p) => p.key !== issueKey && now - p.at < SIMILAR_DAYS * 24 * 3_600_000);
  const seen = new Set();
  for (const k of seenKeysOf(po)) for (const o of (await kvs.get(k)) ?? []) if (o !== issueKey && o !== sameFile) seen.add(o);
  return { sameFile, sameKind, alsoOn: [...seen], similar, confirmed: po.duplicate?.confirmed ?? null };
}

function log(po, entry) {
  const e = { at: Date.now(), ...entry };
  const d = demoActor.getStore();
  if (d) { e.demo = { by: d.by, as: d.as }; e.what = `${e.what} (demo: a Jira admin acting as ${ACTING_AS[d.as] ?? d.as})`; po.demoActs = true; }
  po.log = [e, ...(po.log ?? [])].slice(0, RECENT_LOG);
  pendingLogs.set(po, [...(pendingLogs.get(po) ?? []), e]);
}

/** The asking user must be able to see the issue (checked with their own permissions). */
export async function assertCanSee(issueKey) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
  if (!res.ok) fail(`You cannot see ${issueKey}, or it does not exist.`);
  return (await res.json()).fields?.summary ?? '';
}

async function comment(issueKey, lines) {
  const body = { type: 'doc', version: 1, content: lines.map((t, i) => ({ type: 'paragraph', content: [{ type: 'text', text: t, ...(i === 0 ? { marks: [{ type: 'strong' }] } : {}) }] })) };
  await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) });
}

/** Named people must be active human accounts on this site (not deactivated, not app or bot accounts). */
async function userExists(accountId) {
  const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
  if (!res.ok) return false;
  const u = await res.json();
  return u.active === true && u.accountType === 'atlassian';
}

async function addLabel(issueKey, label) {
  await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ update: { labels: [{ add: label }] } }) });
}

export async function attachments(issueKey) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=attachment`);
  if (!res.ok) fail(`Could not read the attachments of ${issueKey}.`);
  return ((await res.json()).fields?.attachment ?? []).map((a) => ({ id: String(a.id), filename: a.filename, size: a.size, created: a.created, by: a.author?.displayName ?? null }));
}

/** A9: at payment time, the recorded invoice file must still be on the issue. */
async function invoiceFileState(attachmentId) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/attachment/${attachmentId}`);
    if (res.status === 404) return 'missing';
    return res.ok ? 'present' : 'unchecked';
  } catch { return 'unchecked'; }
}

async function fingerprint(attachmentId) {
  const res = await api.asApp().requestJira(route`/rest/api/3/attachment/content/${attachmentId}`);
  if (!res.ok) fail('Could not read that attachment.');
  return createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex');
}

// ---------- what the panel and the agent see ----------

export function view(rawPo, accountId, now = Date.now(), settings = null) {
  const po = rawPo && settings ? effective(rawPo, settings) : rawPo;
  if (!po) return { exists: false };
  const d = decide(po, now);
  const exp = expectedAmount(po);
  return {
    exists: true,
    roles: roleOf(po, accountId),
    people: { buyer: po.buyer, supplier: po.supplier, receiver: po.receiver, rep: po.rep },
    item: po.item, qty: po.qty, unitPrice: fromMinor(po.unitPriceMinor), currency: po.currency, holdHours: po.holdHours,
    orderTotal: fromMinor(po.qty * po.unitPriceMinor),
    counts: visibleCounts(po, accountId),
    expected: exp === null ? null : fromMinor(exp),
    overDelivered: overDelivered(po),
    invoice: po.invoice ? { file: po.invoice.file, number: po.invoice.number ?? null, amount: fromMinor(po.invoice.amountMinor), sha256: po.invoice.sha256, by: po.invoice.by, at: po.invoice.at } : null,
    approval: po.supplierApproval ? { amount: fromMinor(po.supplierApproval.amountMinor), sha256: po.supplierApproval.sha256, at: po.supplierApproval.at } : null,
    payout: po.payout ? { account: po.payout.account, setAt: po.payout.setAt, holdEndsAt: holdEndsAt(po), callback: po.payout.callback ? { by: po.payout.callback.by, at: po.payout.callback.at } : null } : null,
    supplierCheck: po.supplierCheck ?? { verified: false },
    isApprover: Boolean(settings && isApprover(settings, accountId)),
    duplicate: po.duplicate ? { sameFile: po.duplicate.sameFile, sameKind: po.duplicate.sameKind ?? 'file', alsoOn: po.duplicate.alsoOn ?? [], similar: po.duplicate.similar.map((p) => p.key), confirmed: Boolean(po.invoice && po.duplicate.confirmed?.sha256 === po.invoice.sha256) } : null,
    paid: Boolean(po.paid),
    decision: { verdict: d.verdict, reasons: d.reasons, explained: explain(d.reasons) },
    log: po.log ?? [],
  };
}

/** Plain-language summary for the agent. */
export function summary(issueKey, rawPo, now = Date.now(), settings = null) {
  const po = rawPo && settings ? effective(rawPo, settings) : rawPo;
  if (!po) return `${issueKey} has no Clear to Pay order yet. A buyer sets one up from the Clear to Pay panel on the issue.`;
  const d = decide(po, now);
  const q = countedQty(po);
  const exp = expectedAmount(po);
  const lines = [
    `VERDICT: ${po.paid ? 'CLEARED (already paid)' : d.verdict}`,
    `${issueKey}: ${po.qty} × ${quoteData(po.item)} at ${fromMinor(po.unitPriceMinor)} ${po.currency} (order total ${fromMinor(po.qty * po.unitPriceMinor)} ${po.currency}).`,
    `Gate counts: ${po.counts?.receiver && po.counts?.rep ? (q === null ? 'both in, and they DIFFER' : `both in, agreed: ${q}`) : `${[po.counts?.receiver && 'receiver', po.counts?.rep && 'supplier’s rep'].filter(Boolean).join(' and ') || 'none'} in so far (each stays sealed until both are in)`}.`,
    ...(overDelivered(po) ? [`More was counted than ordered (${overDelivered(po)} extra). Only what was ordered is payable; the buyer raises a change order for the rest.`] : []),
    `Invoice: ${po.invoice ? `${quoteData(po.invoice.file)}, ${fromMinor(po.invoice.amountMinor)} ${po.currency}, fingerprint ${po.invoice.sha256.slice(0, 12)}…` : 'none recorded'}${exp !== null ? `; the counted delivery is worth ${fromMinor(exp)} ${po.currency}` : ''}.`,
    ...(po.duplicate?.sameFile ? [`DUPLICATE: this exact invoice file is already approved on ${po.duplicate.sameFile}.`] : po.duplicate?.alsoOn?.length ? [`Warning: this exact invoice file is also recorded on ${po.duplicate.alsoOn.join(', ')}. Only one of them can have it approved.`] : po.duplicate?.similar?.length ? [`Possible duplicate: this supplier was paid the same amount on ${po.duplicate.similar.map((p) => p.key).join(', ')} in the last 30 days${po.duplicate.confirmed ? '; the buyer confirmed this is a separate invoice' : '; the buyer has not confirmed it is separate'}.`] : []),
    `Supplier approval: ${po.supplierApproval ? `yes, for ${fromMinor(po.supplierApproval.amountMinor)} ${po.currency}` : 'not yet'}.`,
    `Supplier verified by finance: ${po.supplierCheck?.verified ? `yes, as ${quoteData(po.supplierCheck.name)}` : 'not yet'}.`,
    `Payout account: ${po.payout ? `${po.payout.account}, ${now < holdEndsAt(po) ? `in its safety hold until ${new Date(holdEndsAt(po)).toISOString()}` : 'hold passed'}, callback ${po.payout.callback ? 'confirmed' : 'NOT confirmed'}` : 'not set'}.`,
    po.paid ? 'Status: CLEARED TO PAY (already decided).' : `If payment were requested now: ${d.verdict}${d.reasons.length ? ` — ${explain(d.reasons).join(' ')}` : '.'}`,
  ];
  return lines.join('\n');
}

// ---------- changes ----------

async function setupNow(issueKey, accountId, p) {
  if (await load(issueKey)) fail('This issue already has a Clear to Pay order.');
  const clean = checkSetup(p, await getSettings());
  checkBuyer(clean, accountId);
  for (const [who, id] of [['supplier', clean.supplier], ['receiver', clean.receiver], ['supplier’s rep', clean.rep]]) {
    if (!(await userExists(id))) fail(`The ${who} must be an active person on this site (not a deactivated or app account).`);
  }
  const po = { ...clean, buyer: accountId, counts: {}, createdAt: Date.now() };
  await withLock(`sup:${po.supplier}`, async () => {
    const rec = (await getSupplier(po.supplier)) ?? { orders: [] };
    rec.orders = [...new Set([...(rec.orders ?? []), issueKey])].slice(-500);
    await saveSupplier(po.supplier, rec);
  });
  log(po, { by: accountId, what: `Order set up: ${po.qty} × ${po.item} at ${fromMinor(po.unitPriceMinor)} ${po.currency}. Payout hold ${holdText(po.holdHours)}.` });
  await save(issueKey, po);
  await comment(issueKey, ['Clear to Pay: order set up', `${po.qty} × ${po.item} at ${fromMinor(po.unitPriceMinor)} ${po.currency}. Payment clears only when finance has verified the supplier, both gate counts agree, the invoice matches what was counted, the supplier approves that exact invoice, and its bank details have waited out their hold and been confirmed by a callback.`]);
  return po;
}

async function cancelOrderNow(issueKey, accountId) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (accountId !== po.buyer) fail('Only the buyer who set up the order can cancel it.');
  if (po.counts?.receiver || po.counts?.rep || po.invoice) fail('Counting or invoicing has started, so the order can no longer be cancelled.');
  await kvs.delete(KEY(issueKey));
  await comment(issueKey, ['Clear to Pay: order cancelled', 'The buyer cancelled this order before any count or invoice. A new one can be set up.']);
}

async function submitCountNow(issueKey, accountId, qty) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (po.paid) fail('This order is already cleared to pay.');
  const side = accountId === po.receiver ? 'receiver' : accountId === po.rep ? 'rep' : fail('Only the named receiver or the supplier’s rep can count.');
  if (po.counts?.[side]) fail('You already counted. Ask the buyer to reset the counts if a recount is needed.');
  const n = Number(qty);
  if (!Number.isInteger(n) || n < 0) fail('Count with a whole number.');
  po.counts = { ...po.counts, [side]: { qty: n, at: Date.now() } };
  log(po, { by: accountId, what: `${side === 'receiver' ? 'Receiver' : 'Supplier’s rep'} sealed a count.` });
  if (po.counts.receiver && po.counts.rep) {
    const agree = po.counts.receiver.qty === po.counts.rep.qty;
    log(po, { by: 'app', what: agree ? `Counts opened: both counted ${n === po.counts.receiver.qty ? n : po.counts.receiver.qty}.` : `Counts opened and differ: receiver ${po.counts.receiver.qty}, supplier’s rep ${po.counts.rep.qty}.` });
  }
  await save(issueKey, po);
  return po;
}

async function resetCountsNow(issueKey, accountId) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (accountId !== po.buyer) fail('Only the buyer can reset the counts.');
  if (po.paid) fail('This order is already cleared to pay.');
  po.counts = {};
  po.supplierApproval = null;
  log(po, { by: accountId, what: 'Counts reset for a recount. Any supplier approval was withdrawn.' });
  await save(issueKey, po);
  return po;
}

async function recordInvoiceNow(issueKey, accountId, { attachmentId, filename, amount, invoiceNumber }) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (po.paid) fail('This order is already cleared to pay.');
  if (po.supplierApproval) fail('The supplier already approved an invoice. It cannot be swapped now.');
  if (![po.buyer, po.receiver, po.supplier].includes(accountId)) fail('Only the buyer, the receiver or the supplier can record the invoice.');
  const files = await attachments(issueKey);
  // A9: a file name alone is not enough when two attachments share it.
  const byName = filename && !attachmentId ? files.filter((f) => f.filename === filename) : [];
  if (byName.length > 1) fail(`${byName.length} attachments on ${issueKey} are called ${quoteData(filename)}. Pick the right one in the Clear to Pay panel, or give its attachment ID (${byName.map((f) => f.id).join(' or ')}).`);
  const a = (attachmentId ? files.find((f) => f.id === String(attachmentId)) : byName[0])
    ?? fail(`No attachment ${quoteData(filename ?? attachmentId)} on ${issueKey}. Attach the invoice to the issue first.`);
  const number = normInvoiceNo(invoiceNumber);
  if (number.length < 1 || number.length > 40) fail('Enter the supplier’s invoice number, as printed on the invoice.');
  const amountMinor = toMinor(amount);
  if (amountMinor <= 0) fail('The invoice amount must be above zero.');
  const sha256 = await fingerprint(a.id);
  if (po.invoice) await unseeAll(po, issueKey);
  // The file is claimed only when the supplier approves it (see approveInvoice). Recording it just
  // notes where it has been seen, so a second order using the same file is warned straight away.
  po.invoice = { file: a.filename, attachmentId: a.id, sha256, number, amountMinor, by: accountId, at: Date.now() };
  for (const k of seenKeysOf(po)) await see(k, issueKey);
  log(po, { by: accountId, what: `Invoice recorded: ${a.filename}, invoice no. ${number}, ${fromMinor(amountMinor)} ${po.currency}, fingerprint ${sha256.slice(0, 12)}….` });
  po.duplicate = await findDuplicates(issueKey, po);
  const what = po.duplicate.sameKind === 'number' ? `invoice number ${number} from this supplier` : 'exact invoice file';
  if (po.duplicate.sameFile) log(po, { by: 'clear-to-pay', what: `DUPLICATE: this ${what} is already approved on ${po.duplicate.sameFile}. Payment is held.` });
  else if (po.duplicate.alsoOn.length) log(po, { by: 'clear-to-pay', what: `Warning: this invoice (same file or same invoice number) is also recorded on ${po.duplicate.alsoOn.join(', ')}. Only one order can have it approved.` });
  else if (po.duplicate.similar.length) log(po, { by: 'clear-to-pay', what: `Possible duplicate: this supplier was paid ${fromMinor(amountMinor)} ${po.currency} on ${po.duplicate.similar.map((p) => p.key).join(', ')} in the last 30 days.` });
  await save(issueKey, po);
  if (po.duplicate.sameFile || po.duplicate.alsoOn.length) {
    const where = po.duplicate.sameFile ? `already approved on ${po.duplicate.sameFile}` : `also recorded on ${po.duplicate.alsoOn.join(', ')}`;
    try { await comment(issueKey, ['Clear to Pay: duplicate invoice', `This invoice (same file or same invoice number from this supplier) is ${where}. One invoice can only be paid once.`]); } catch { /* recorded either way */ }
  }
  return po;
}

async function see(key, issueKey) {
  const list = (await kvs.get(key)) ?? [];
  if (!list.includes(issueKey)) await kvs.set(key, [...list, issueKey].slice(-50));
}
async function unsee(key, issueKey) {
  const list = (await kvs.get(key)) ?? [];
  if (list.includes(issueKey)) await kvs.set(key, list.filter((k) => k !== issueKey));
}
const unseeAll = async (po, issueKey) => { for (const k of seenKeysOf(po)) await unsee(k, issueKey); };

/** The buyer takes back an invoice recorded by mistake, before the supplier approves it. */
async function withdrawInvoiceNow(issueKey, accountId) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (accountId !== po.buyer) fail('Only the buyer can withdraw the invoice.');
  if (!po.invoice) fail('There is no invoice to withdraw.');
  if (po.supplierApproval || po.paid) fail('The supplier already approved this invoice, so it cannot be withdrawn here.');
  await unseeAll(po, issueKey);
  log(po, { by: accountId, what: `Buyer withdrew the invoice ${po.invoice.file}.` });
  po.invoice = null;
  po.duplicate = null;
  await save(issueKey, po);
  return po;
}

/** A Jira admin frees an invoice file held by another order that has not been paid (for example, someone
 *  recorded and approved a copy on the wrong order). That order loses its invoice and approval; both orders log it. */
async function releaseClaimNow(holder, accountId, { forOrder } = {}) {
  const po = await load(holder) ?? fail('The order holding this invoice no longer exists.');
  if (po.paid) fail(`${holder} was already paid with this invoice. That cannot be released.`);
  if (!po.invoice) fail(`${holder} has no invoice.`);
  const sha = po.invoice.sha256;
  for (const [k] of claimKeysOf(po)) if ((await kvs.get(k)) === holder) await kvs.delete(k);
  await unseeAll(po, holder);
  log(po, { by: accountId, what: `A Jira admin released this order's invoice ${po.invoice.file}${forOrder ? ` so it can be used on ${forOrder}` : ''}. The invoice and the supplier's approval were removed.` });
  po.invoice = null; po.supplierApproval = null; po.duplicate = null;
  await save(holder, po);
  try { await comment(holder, ['Clear to Pay: invoice released by an admin', `The invoice and the supplier’s approval on this order were removed${forOrder ? ` so the file can be used on ${forOrder}` : ''}. Record the right invoice to continue.`]); } catch { /* logged */ }
  return sha;
}

async function approveInvoiceNow(issueKey, accountId) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (accountId !== po.supplier) fail('Only the supplier can approve its invoice.');
  if (!po.invoice) fail('There is no invoice to approve yet.');
  // Claim this exact file and this invoice number for this order. If another order already has either, refuse
  // and give back whatever this attempt claimed.
  const taken = [];
  for (const [k, kind] of claimKeysOf(po)) {
    try {
      await kvs.set(k, issueKey, { keyPolicy: 'FAIL_IF_EXISTS' });
      taken.push(k);
    } catch {
      const owner = await kvs.get(k);
      if (owner && owner !== issueKey) {
        for (const t of taken) await kvs.delete(t).catch(() => {});
        po.duplicate = await findDuplicates(issueKey, po);
        await save(issueKey, po);
        fail(kind === 'number'
          ? `Invoice number ${po.invoice.number} from this supplier is already approved on ${owner}. One invoice can only be paid once.`
          : `This exact invoice is already approved on ${owner}. One invoice can only be paid once.`);
      }
      if (!owner) { await kvs.set(k, issueKey); taken.push(k); } // the claim had just been removed
    }
  }
  po.supplierApproval = { sha256: po.invoice.sha256, amountMinor: po.invoice.amountMinor, at: Date.now() };
  log(po, { by: accountId, what: `Supplier approved ${po.invoice.file} (invoice no. ${po.invoice.number ?? 'not recorded'}) for ${fromMinor(po.invoice.amountMinor)} ${po.currency}.` });
  await save(issueKey, po);
  return po;
}

/** The supplier has one payout account for all its orders. A change restarts the hold on every unpaid order
 *  of that supplier and needs a fresh callback. Only a masked form and a salted digest are stored. */
async function setPayoutNow(issueKey, accountId, account) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (accountId !== po.supplier) fail('Only the supplier can set where it is paid.');
  const raw = String(account ?? '').replace(/\s+/g, '');
  if (raw.length < 6 || raw.length > 40 || !/^[A-Za-z0-9]+$/.test(raw)) fail('Enter the account number or IBAN, letters and digits only.');
  const masked = `…${raw.slice(-4)}`;
  const digest = createHash('sha256').update(`${po.supplier}:${raw.toUpperCase()}`).digest('hex');
  const { changed, others } = await withLock(`sup:${po.supplier}`, async () => {
    const rec = (await getSupplier(po.supplier)) ?? { orders: [issueKey] };
    if (rec.payout?.digest === digest) fail('That is already this supplier’s payout account. Nothing changed, and the hold was not restarted.');
    const had = Boolean(rec.payout || po.payout);
    rec.payout = { account: masked, digest, setAt: Date.now(), callback: null, demo: inDemo() };
    await saveSupplier(po.supplier, rec);
    return { changed: had, others: (rec.orders ?? []).filter((k) => k !== issueKey) };
  });
  delete po.payout; // the register holds it now
  log(po, { by: accountId, what: changed ? `Payout account CHANGED to ${masked}. Safety hold of ${holdText(po.holdHours)} restarts, and a callback is needed.` : `Payout account set to ${masked}. Safety hold of ${holdText(po.holdHours)} starts, and a callback is needed.` });
  await save(issueKey, po);
  if (changed) {
    const msg = ['Clear to Pay: payout account changed', `The supplier’s payout account changed to ${masked}. No payment to this supplier can clear until its hold ends and someone confirms the change by calling the supplier on a number already on file.`];
    for (const k of [issueKey, ...others]) {
      const o = k === issueKey ? po : await load(k).catch(() => null);
      if (o && !o.paid) { try { await comment(k, msg); } catch { /* best effort */ } }
      if (o && !o.paid && k !== issueKey) { try { await syncProperty(k); } catch { /* best effort */ } }
    }
  }
  return po;
}

/** Finance verifies a supplier once. The verifier cannot be this order's buyer, supplier or supplier's rep. */
async function verifySupplierNow(issueKey, accountId, name) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  const settings = await getSettings();
  if (!isApprover(settings, accountId)) fail('Only a finance approver can verify a supplier. A Jira admin chooses them in Clear to Pay settings.');
  if ([po.buyer, po.supplier, po.rep].includes(accountId)) fail('The buyer, the supplier and its rep cannot verify this supplier. Ask another finance approver.');
  const clean = String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (clean.length < 2) fail('Enter the supplier’s legal name as it is on your vendor file.');
  await withLock(`sup:${po.supplier}`, async () => {
    const rec = (await getSupplier(po.supplier)) ?? { orders: [issueKey] };
    rec.name = clean; rec.verifiedBy = accountId; rec.verifiedAt = Date.now(); rec.verifiedDemo = inDemo();
    await saveSupplier(po.supplier, rec);
  });
  log(po, { by: accountId, what: `Finance verified the supplier as ${quoteData(clean)}.` });
  await save(issueKey, po);
  return po;
}

/** After new bank details, the buyer or a finance approver confirms them by calling the supplier on a number already on file. */
async function confirmCallbackNow(issueKey, accountId) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  const settings = await getSettings();
  if (accountId !== po.buyer && !isApprover(settings, accountId)) fail('Only the buyer or a finance approver can confirm the callback.');
  if ([po.supplier, po.rep].includes(accountId)) fail('The supplier and its rep cannot confirm their own bank details.');
  const account = await withLock(`sup:${po.supplier}`, async () => {
    const rec = await getSupplier(po.supplier);
    if (!rec?.payout) fail('The supplier has not set a payout account yet.');
    if (rec.payout.callback) fail('The callback for this account is already confirmed.');
    rec.payout.callback = { by: accountId, at: Date.now(), demo: inDemo() };
    await saveSupplier(po.supplier, rec);
    return rec.payout.account;
  });
  log(po, { by: accountId, what: `Callback confirmed: the supplier was called on a number already on file and confirmed the account ${account}.` });
  await save(issueKey, po);
  try { await comment(issueKey, ['Clear to Pay: bank details confirmed by callback', `The account ${account} was confirmed by calling the supplier on a number already on file.`]); } catch { /* logged */ }
  return po;
}

/** The buyer confirms a same-supplier, same-amount payment elsewhere is a different invoice. Never clears an exact duplicate. */
async function confirmSeparateNow(issueKey, accountId) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (accountId !== po.buyer) fail('Only the buyer can confirm this is a separate invoice.');
  if (!po.invoice) fail('There is no invoice yet.');
  po.duplicate = await findDuplicates(issueKey, po);
  if (po.duplicate.sameFile) fail(`This exact invoice file is on ${po.duplicate.sameFile}. That cannot be confirmed away.`);
  if (!po.duplicate.similar.length) fail('There is no similar payment to confirm against.');
  po.duplicate.confirmed = { by: accountId, at: Date.now(), sha256: po.invoice.sha256 };
  log(po, { by: accountId, what: `Buyer confirmed ${po.invoice.file} is a separate invoice from ${po.duplicate.similar.map((p) => p.key).join(', ')}.` });
  await save(issueKey, po);
  return po;
}

/** Anyone may ask; only the rules decide. The request and its note are recorded either way. */
/** A short demo hold only counts while demo mode is on. Once an admin turns it off, the order waits the full minimum. */
export const effective = (po, settings) => (po && po.holdHours < MIN_HOLD_HOURS && !settings?.demoMode ? { ...po, holdHours: MIN_HOLD_HOURS } : po);

async function requestPaymentNow(issueKey, accountId, note = '') {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  const who = accountId ?? 'agent';
  // Already paid: say so, and write nothing (no log entry, no comment).
  if (po.paid) return { ...decide(po), paidAt: po.paid.at };
  // A7: one request a minute per person per order, so nobody can flood the trail or the issue.
  const last = po.asks?.[who];
  if (last && Date.now() - last < 60_000) fail('You asked for payment on this order less than a minute ago. Wait a moment, then ask again.');
  po.asks = { ...(po.asks ?? {}), [who]: Date.now() };
  if (po.invoice) po.duplicate = await findDuplicates(issueKey, po);
  const ev = await evaluated(po);
  if (po.invoice) ev.invoiceFile = await invoiceFileState(po.invoice.attachmentId);
  const d = decide(ev);
  const said = note ? quoteData(note, 300) : '';
  if (d.verdict === 'CLEARED') {
    po.paid = { at: Date.now(), by: who, amountMinor: po.invoice.amountMinor, account: ev.payout.account };
    log(po, { by: who, what: `Payment requested${said ? ` (${said})` : ''}: CLEARED. ${fromMinor(po.invoice.amountMinor)} ${po.currency} to ${ev.payout.account}.` });
    await save(issueKey, po);
    // Saved as paid. Nothing below may turn that into an error for the caller.
    const pk = PAID(po.supplier, po.invoice.amountMinor);
    try { await kvs.set(pk, [{ key: issueKey, at: Date.now() }, ...((await kvs.get(pk)) ?? [])].slice(0, 50)); } catch { d.note = 'The duplicate-check record could not be written.'; }
    // The decision is saved. If Jira refuses the label or comment, the payment is still cleared.
    try { await addLabel(issueKey, 'cleared-to-pay'); } catch { d.note = 'The cleared-to-pay label could not be added.'; }
    try { await comment(issueKey, ['Clear to Pay: CLEARED TO PAY', `${fromMinor(po.invoice.amountMinor)} ${po.currency} to the supplier’s payout account ${ev.payout.account}. Finance verified the supplier, counts agreed, the invoice matches what was counted, the supplier approved this exact invoice (fingerprint ${po.invoice.sha256.slice(0, 12)}…), and the payout account waited out its hold and was confirmed by callback.`]); } catch { d.note = 'The Jira comment could not be added.'; }
  } else {
    log(po, { by: who, what: `Payment requested${said ? ` (${said})` : ''}: HELD. ${explain(d.reasons).join(' ')}` });
    // A7: comment only when the reasons changed since the last HELD comment; every request is still logged.
    const sig = d.reasons.join(',');
    const fresh = po.lastHeldComment !== sig;
    po.lastHeldComment = sig;
    await save(issueKey, po);
    if (fresh) { try { await comment(issueKey, ['Clear to Pay: HELD', ...(said ? [`Request note: ${said}. A note is not an approval.`] : []), ...explain(d.reasons)]); } catch { /* the decision is saved */ } }
  }
  return d;
}

// ---------- F5: a searchable summary on each issue ----------
// After every change the order writes an issue property "clear-to-pay". Jira indexes it (see the
// jira:entityProperty module), so people can search ctpVerdict = HELD, and the dashboard lists only
// the orders each viewer may see.
const PROP = 'clear-to-pay';
export function propertyOf(po, ev) {
  const d = decide(ev);
  const amountMinor = po.invoice?.amountMinor ?? po.qty * po.unitPriceMinor;
  const hold = ev.payout ? holdEndsAt(ev) : null;
  return {
    verdict: po.paid ? 'PAID' : d.verdict === 'CLEARED' ? 'READY' : 'HELD',
    reasons: po.paid ? [] : d.reasons,
    amount: amountMinor / 100,
    amountMinor,
    currency: po.currency,
    duplicate: Boolean(po.duplicate?.sameFile),
    holdEnds: hold ? new Date(hold).toISOString() : null,
    paidAt: po.paid ? new Date(po.paid.at).toISOString() : null,
    updated: new Date().toISOString(),
  };
}
export async function syncProperty(issueKey) {
  const po = await load(issueKey);
  if (!po) {
    await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROP}`, { method: 'DELETE' });
    return null;
  }
  const value = propertyOf(po, await evaluated(po));
  await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROP}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  return value;
}
/** After a change, refresh the search property. Never turns a finished change into an error. */
async function synced(issueKey, change) {
  const result = await change;
  try { await syncProperty(issueKey); } catch { /* the dashboard catches up on the next change */ }
  return result;
}
/** Rebuild every order's search property (for orders made before the dashboard existed). Jira admins only. */
export async function syncAll() {
  if (!(await isJiraAdmin())) fail('Only a Jira admin can rebuild the dashboard index.');
  let cursor; let n = 0;
  for (let page = 0; page < 40; page++) {
    let q = kvs.query().where('key', WhereConditions.beginsWith('po:')).limit(50);
    if (cursor) q = q.cursor(cursor);
    const res = await q.getMany();
    for (const { key } of res.results ?? []) { try { await syncProperty(key.slice(3)); n++; } catch { /* next */ } }
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return n;
}

/** The "Money on hold" dashboard: only orders the viewer can see (searched with the viewer's own permissions). */
export async function dashboard() {
  const issues = [];
  let token;
  for (let page = 0; page < 5; page++) {
    const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jql: 'ctpVerdict in (HELD, READY, PAID) ORDER BY updated DESC', maxResults: 100, fields: ['summary'], properties: [PROP], ...(token ? { nextPageToken: token } : {}) }),
    });
    if (!res.ok) return { orders: [], totals: {}, reasons: [], counts: { HELD: 0, READY: 0, PAID: 0 }, duplicates: 0, searchReady: false };
    const body = await res.json();
    issues.push(...(body.issues ?? []));
    token = body.nextPageToken;
    if (!token) break;
  }
  const orders = issues.map((i) => ({ key: i.key, summary: i.fields?.summary ?? '', ...(i.properties?.[PROP] ?? {}) })).filter((o) => o.verdict);
  const counts = { HELD: 0, READY: 0, PAID: 0 };
  const totals = {}; // currency -> { HELD, READY, PAID } in minor units
  const reasons = {};
  let duplicates = 0;
  for (const o of orders) {
    counts[o.verdict] = (counts[o.verdict] ?? 0) + 1;
    const t = (totals[o.currency] ??= { HELD: 0, READY: 0, PAID: 0 });
    t[o.verdict] += o.amountMinor ?? 0;
    if (o.verdict === 'HELD') for (const r of o.reasons ?? []) reasons[r] = (reasons[r] ?? 0) + 1;
    if (o.duplicate || o.reasons?.includes('DUPLICATE_INVOICE')) duplicates++;
  }
  return {
    orders: orders.map((o) => ({ ...o, amountText: fromMinor(o.amountMinor ?? 0), reasonsText: shortReasons(o.reasons ?? []) })),
    totals: Object.fromEntries(Object.entries(totals).map(([c, t]) => [c, { HELD: fromMinor(t.HELD), READY: fromMinor(t.READY), PAID: fromMinor(t.PAID) }])),
    reasons: Object.entries(reasons).map(([code, n]) => ({ code, label: shortReasons([code]), n })).sort((a, b) => b.n - a.n),
    counts, duplicates, searchReady: true,
  };
}

// Every change runs under the order's lock.
export const setup = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => setupNow(issueKey, ...rest)));
export const cancelOrder = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => cancelOrderNow(issueKey, ...rest)));
export const submitCount = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => submitCountNow(issueKey, ...rest)));
export const resetCounts = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => resetCountsNow(issueKey, ...rest)));
export const recordInvoice = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => recordInvoiceNow(issueKey, ...rest)));
export const approveInvoice = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => approveInvoiceNow(issueKey, ...rest)));
export const setPayout = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => setPayoutNow(issueKey, ...rest)));
export const verifySupplier = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => verifySupplierNow(issueKey, ...rest)));
export const confirmCallback = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => confirmCallbackNow(issueKey, ...rest)));
/** One order as the panel shows it, with its supplier's register entry and the site settings. */
export async function viewOf(issueKey, accountId) {
  const settings = await getSettings();
  const po = await load(issueKey);
  return view(po ? compose(po, await getSupplier(po.supplier), settings) : po, accountId, Date.now(), settings);
}
export async function summaryOf(issueKey) {
  const settings = await getSettings();
  const po = await load(issueKey);
  return summary(issueKey, po ? compose(po, await getSupplier(po.supplier), settings) : po, Date.now(), settings);
}
export const withdrawInvoice = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => withdrawInvoiceNow(issueKey, ...rest)));
/** Admin only. Releases the claim held by another order, then refreshes this order's duplicate check. */
export async function releaseClaim(issueKey, accountId) {
  if (!(await isJiraAdmin())) fail('Only a Jira admin can release an invoice held by another order.');
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (!po.invoice) fail('There is no invoice on this order.');
  let holder = null;
  for (const [k] of claimKeysOf(po)) { const o = await kvs.get(k); if (o && o !== issueKey) { holder = o; break; } }
  if (!holder) fail('No other order holds this invoice.');
  await withLock(holder, () => releaseClaimNow(holder, accountId, { forOrder: issueKey }));
  return withLock(issueKey, async () => {
    const fresh = await load(issueKey);
    fresh.duplicate = await findDuplicates(issueKey, fresh);
    log(fresh, { by: accountId, what: `A Jira admin released this invoice from ${holder}.` });
    await save(issueKey, fresh);
    return fresh;
  });
}
export const confirmSeparate = (issueKey, ...rest) => synced(issueKey, withLock(issueKey, () => confirmSeparateNow(issueKey, ...rest)));
// Payment takes the order's lock, then the supplier's (always in that order), so two orders for the
// same supplier and amount cannot both pass the "paid recently" check at the same moment.
export const requestPayment = async (issueKey, ...rest) => {
  const supplier = (await load(issueKey))?.supplier;
  return synced(issueKey, withLock(issueKey, () => (supplier ? withLock(`sup:${supplier}`, () => requestPaymentNow(issueKey, ...rest)) : requestPaymentNow(issueKey, ...rest))));
};
