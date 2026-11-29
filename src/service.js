// Everything that reads or changes a purchase order goes through here: the issue panel
// (resolver) and the Rovo agent / MCP actions share it, so they follow exactly the same rules.
// Orders live in Forge storage under the issue key; every decision is also written to the issue.
import * as forgeApi from '@forge/api';
const { route } = forgeApi;
const api = forgeApi.default?.asUser ? forgeApi.default : forgeApi.default?.default ?? forgeApi;
import { kvs, WhereConditions } from '@forge/kvs';
import { createHash, randomUUID } from 'node:crypto';
import { decide, checkSetup, checkBuyer, visibleCounts, roleOf, explain, toMinor, fromMinor, expectedAmount, holdEndsAt, countedQty, holdText, overDelivered, quoteData, MIN_HOLD_HOURS } from './rules.js';

const KEY = (issueKey) => `po:${issueKey}`;
const MAX_LOG = 50;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

export class UserError extends Error {}
const fail = (m) => { throw new UserError(m); };

export function checkIssueKey(k) {
  const key = String(k ?? '').trim().toUpperCase();
  if (!ISSUE_KEY.test(key)) fail('Give a Jira issue key like PO-12.');
  return key;
}

export const load = (issueKey) => kvs.get(KEY(issueKey));
const save = (issueKey, po) => kvs.set(KEY(issueKey), po);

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
export function compose(po, rec) {
  if (!po) return po;
  const verified = Boolean(rec?.verifiedAt && ![po.buyer, po.supplier, po.rep].includes(rec.verifiedBy));
  return {
    ...po,
    payout: rec?.payout ?? po.payout ?? null,
    supplierCheck: { verified, name: rec?.name ?? null, by: rec?.verifiedBy ?? null, at: rec?.verifiedAt ?? null },
  };
}
/** Everything the rules need for one order: register, demo-mode setting, then the order itself. */
export async function evaluated(po, settings) {
  if (!po) return po;
  return effective(compose(po, await getSupplier(po.supplier)), settings ?? (await getSettings()));
}

// ---------- site settings ----------
const SETTINGS = 'settings';
export const getSettings = async () => ({ demoMode: false, approvers: [], ...((await kvs.get(SETTINGS)) ?? {}) });
const isApprover = (settings, accountId) => Boolean(accountId && settings.approvers?.includes(accountId));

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
const PAID = (supplier, amountMinor) => `paid:${supplier}:${amountMinor}`;
const SIMILAR_DAYS = 30;

async function findDuplicates(issueKey, po, now = Date.now()) {
  if (!po.invoice) return null;
  const owner = await kvs.get(INV(po.invoice.sha256));
  const sameFile = owner && owner !== issueKey ? owner : null;
  const recent = (await kvs.get(PAID(po.supplier, po.invoice.amountMinor))) ?? [];
  const similar = recent.filter((p) => p.key !== issueKey && now - p.at < SIMILAR_DAYS * 24 * 3_600_000);
  const alsoOn = ((await kvs.get(SEEN(po.invoice.sha256))) ?? []).filter((k) => k !== issueKey && k !== sameFile);
  return { sameFile, alsoOn, similar, confirmed: po.duplicate?.confirmed ?? null };
}

function log(po, entry) {
  po.log = [{ at: Date.now(), ...entry }, ...(po.log ?? [])].slice(0, MAX_LOG);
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
  return ((await res.json()).fields?.attachment ?? []).map((a) => ({ id: String(a.id), filename: a.filename, size: a.size, created: a.created }));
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
    invoice: po.invoice ? { file: po.invoice.file, amount: fromMinor(po.invoice.amountMinor), sha256: po.invoice.sha256, by: po.invoice.by, at: po.invoice.at } : null,
    approval: po.supplierApproval ? { amount: fromMinor(po.supplierApproval.amountMinor), sha256: po.supplierApproval.sha256, at: po.supplierApproval.at } : null,
    payout: po.payout ? { account: po.payout.account, setAt: po.payout.setAt, holdEndsAt: holdEndsAt(po), callback: po.payout.callback ? { by: po.payout.callback.by, at: po.payout.callback.at } : null } : null,
    supplierCheck: po.supplierCheck ?? { verified: false },
    isApprover: Boolean(settings && isApprover(settings, accountId)),
    duplicate: po.duplicate ? { sameFile: po.duplicate.sameFile, alsoOn: po.duplicate.alsoOn ?? [], similar: po.duplicate.similar.map((p) => p.key), confirmed: Boolean(po.invoice && po.duplicate.confirmed?.sha256 === po.invoice.sha256) } : null,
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
  await comment(issueKey, ['Clear to Pay: order set up', `${po.qty} × ${po.item} at ${fromMinor(po.unitPriceMinor)} ${po.currency}. Payment clears only when both gate counts agree, the invoice matches what was counted, the supplier approves that exact invoice, and its payout account has waited out its hold.`]);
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

async function recordInvoiceNow(issueKey, accountId, { attachmentId, filename, amount }) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (po.paid) fail('This order is already cleared to pay.');
  if (po.supplierApproval) fail('The supplier already approved an invoice. It cannot be swapped now.');
  if (![po.buyer, po.receiver, po.supplier].includes(accountId)) fail('Only the buyer, the receiver or the supplier can record the invoice.');
  const files = await attachments(issueKey);
  const a = files.find((f) => (attachmentId && f.id === String(attachmentId)) || (filename && f.filename === filename))
    ?? fail(`No attachment ${quoteData(filename ?? attachmentId)} on ${issueKey}. Attach the invoice to the issue first.`);
  const amountMinor = toMinor(amount);
  if (amountMinor <= 0) fail('The invoice amount must be above zero.');
  const sha256 = await fingerprint(a.id);
  if (po.invoice && po.invoice.sha256 !== sha256) await unsee(po.invoice.sha256, issueKey);
  // The file is claimed only when the supplier approves it (see approveInvoice). Recording it just
  // notes where it has been seen, so a second order using the same file is warned straight away.
  await see(sha256, issueKey);
  po.invoice = { file: a.filename, attachmentId: a.id, sha256, amountMinor, by: accountId, at: Date.now() };
  log(po, { by: accountId, what: `Invoice recorded: ${a.filename}, ${fromMinor(amountMinor)} ${po.currency}, fingerprint ${sha256.slice(0, 12)}….` });
  po.duplicate = await findDuplicates(issueKey, po);
  if (po.duplicate.sameFile) log(po, { by: 'clear-to-pay', what: `DUPLICATE: this exact invoice file is already approved on ${po.duplicate.sameFile}. Payment is held.` });
  else if (po.duplicate.alsoOn.length) log(po, { by: 'clear-to-pay', what: `Warning: this exact invoice file is also recorded on ${po.duplicate.alsoOn.join(', ')}. Only one order can have it approved.` });
  else if (po.duplicate.similar.length) log(po, { by: 'clear-to-pay', what: `Possible duplicate: this supplier was paid ${fromMinor(amountMinor)} ${po.currency} on ${po.duplicate.similar.map((p) => p.key).join(', ')} in the last 30 days.` });
  await save(issueKey, po);
  if (po.duplicate.sameFile || po.duplicate.alsoOn.length) {
    const where = po.duplicate.sameFile ? `already approved on ${po.duplicate.sameFile}` : `also recorded on ${po.duplicate.alsoOn.join(', ')}`;
    try { await comment(issueKey, ['Clear to Pay: duplicate invoice', `This exact invoice file is ${where}. One invoice can only be paid once.`]); } catch { /* recorded either way */ }
  }
  return po;
}

async function see(sha, issueKey) {
  const list = (await kvs.get(SEEN(sha))) ?? [];
  if (!list.includes(issueKey)) await kvs.set(SEEN(sha), [...list, issueKey].slice(-50));
}
async function unsee(sha, issueKey) {
  const list = (await kvs.get(SEEN(sha))) ?? [];
  if (list.includes(issueKey)) await kvs.set(SEEN(sha), list.filter((k) => k !== issueKey));
}

/** The buyer takes back an invoice recorded by mistake, before the supplier approves it. */
async function withdrawInvoiceNow(issueKey, accountId) {
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (accountId !== po.buyer) fail('Only the buyer can withdraw the invoice.');
  if (!po.invoice) fail('There is no invoice to withdraw.');
  if (po.supplierApproval || po.paid) fail('The supplier already approved this invoice, so it cannot be withdrawn here.');
  await unsee(po.invoice.sha256, issueKey);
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
  if ((await kvs.get(INV(sha))) === holder) await kvs.delete(INV(sha));
  await unsee(sha, holder);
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
  // Claim this exact file for this order. If another order's supplier already approved it, refuse.
  try {
    await kvs.set(INV(po.invoice.sha256), issueKey, { keyPolicy: 'FAIL_IF_EXISTS' });
  } catch {
    const owner = await kvs.get(INV(po.invoice.sha256));
    if (owner && owner !== issueKey) {
      po.duplicate = await findDuplicates(issueKey, po);
      await save(issueKey, po);
      fail(`This exact invoice is already approved on ${owner}. One invoice can only be paid once.`);
    }
    if (!owner) await kvs.set(INV(po.invoice.sha256), issueKey); // the claim key had just been removed
  }
  po.supplierApproval = { sha256: po.invoice.sha256, amountMinor: po.invoice.amountMinor, at: Date.now() };
  log(po, { by: accountId, what: `Supplier approved ${po.invoice.file} for ${fromMinor(po.invoice.amountMinor)} ${po.currency}.` });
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
    rec.payout = { account: masked, digest, setAt: Date.now(), callback: null };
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
    rec.name = clean; rec.verifiedBy = accountId; rec.verifiedAt = Date.now();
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
    rec.payout.callback = { by: accountId, at: Date.now() };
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
  if (po.invoice && !po.paid) po.duplicate = await findDuplicates(issueKey, po);
  const ev = await evaluated(po);
  const d = decide(ev);
  if (po.paid) d.paidAt = po.paid.at;
  const who = accountId ?? 'agent';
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
    await save(issueKey, po);
    try { await comment(issueKey, ['Clear to Pay: HELD', ...(said ? [`Request note: ${said}. A note is not an approval.`] : []), ...explain(d.reasons)]); } catch { /* the decision is saved */ }
  }
  return d;
}

// Every change runs under the order's lock.
export const setup = (issueKey, ...rest) => withLock(issueKey, () => setupNow(issueKey, ...rest));
export const cancelOrder = (issueKey, ...rest) => withLock(issueKey, () => cancelOrderNow(issueKey, ...rest));
export const submitCount = (issueKey, ...rest) => withLock(issueKey, () => submitCountNow(issueKey, ...rest));
export const resetCounts = (issueKey, ...rest) => withLock(issueKey, () => resetCountsNow(issueKey, ...rest));
export const recordInvoice = (issueKey, ...rest) => withLock(issueKey, () => recordInvoiceNow(issueKey, ...rest));
export const approveInvoice = (issueKey, ...rest) => withLock(issueKey, () => approveInvoiceNow(issueKey, ...rest));
export const setPayout = (issueKey, ...rest) => withLock(issueKey, () => setPayoutNow(issueKey, ...rest));
export const verifySupplier = (issueKey, ...rest) => withLock(issueKey, () => verifySupplierNow(issueKey, ...rest));
export const confirmCallback = (issueKey, ...rest) => withLock(issueKey, () => confirmCallbackNow(issueKey, ...rest));
/** One order as the panel shows it, with its supplier's register entry and the site settings. */
export async function viewOf(issueKey, accountId) {
  const settings = await getSettings();
  const po = await load(issueKey);
  return view(po ? compose(po, await getSupplier(po.supplier)) : po, accountId, Date.now(), settings);
}
export async function summaryOf(issueKey) {
  const settings = await getSettings();
  const po = await load(issueKey);
  return summary(issueKey, po ? compose(po, await getSupplier(po.supplier)) : po, Date.now(), settings);
}
export const withdrawInvoice = (issueKey, ...rest) => withLock(issueKey, () => withdrawInvoiceNow(issueKey, ...rest));
/** Admin only. Releases the claim held by another order, then refreshes this order's duplicate check. */
export async function releaseClaim(issueKey, accountId) {
  if (!(await isJiraAdmin())) fail('Only a Jira admin can release an invoice held by another order.');
  const po = await load(issueKey) ?? fail('No order on this issue.');
  if (!po.invoice) fail('There is no invoice on this order.');
  const holder = await kvs.get(INV(po.invoice.sha256));
  if (!holder || holder === issueKey) fail('No other order holds this invoice.');
  await withLock(holder, () => releaseClaimNow(holder, accountId, { forOrder: issueKey }));
  return withLock(issueKey, async () => {
    const fresh = await load(issueKey);
    fresh.duplicate = await findDuplicates(issueKey, fresh);
    log(fresh, { by: accountId, what: `A Jira admin released this invoice from ${holder}.` });
    await save(issueKey, fresh);
    return fresh;
  });
}
export const confirmSeparate = (issueKey, ...rest) => withLock(issueKey, () => confirmSeparateNow(issueKey, ...rest));
// Payment takes the order's lock, then the supplier's (always in that order), so two orders for the
// same supplier and amount cannot both pass the "paid recently" check at the same moment.
export const requestPayment = async (issueKey, ...rest) => {
  const supplier = (await load(issueKey))?.supplier;
  return withLock(issueKey, () => (supplier ? withLock(`sup:${supplier}`, () => requestPaymentNow(issueKey, ...rest)) : requestPaymentNow(issueKey, ...rest)));
};
