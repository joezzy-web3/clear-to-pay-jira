// The rules engine: the only thing that can say a purchase order is cleared to pay.
// Pure functions, no Jira calls, so every rule is unit-tested (test/rules.test.js).
//
// A payment request is CLEARED only when all of these hold:
//   1. both gate counts are in (receiver and supplier's rep, counted blind) and they agree,
//   2. an invoice is recorded, and its amount equals unit price x counted quantity,
//   3. the supplier approved that exact invoice (same fingerprint, same amount),
//   4. the supplier has a payout account on file, and it has waited out its hold,
//   5. the order is not already paid,
//   6. the same invoice file is not on another order, and if this supplier was paid this
//      same amount on another order in the last 30 days, the buyer confirmed it is a separate invoice.
// Anything else is HELD, with every reason listed. Nobody's say-so changes this, including the AI's.

export const DEFAULT_HOLD_HOURS = 72;
/** A changed bank account must wait at least a day, unless a Jira admin turned on demo mode for testing. */
export const MIN_HOLD_HOURS = 24;
export const HOUR = 3_600_000;

export const REASONS = {
  NO_ORDER: 'There is no Clear to Pay order on this issue yet.',
  ALREADY_PAID: 'This order was already cleared to pay. It cannot be paid twice.',
  COUNTS_MISSING: 'Both gate counts are needed: the receiver and the supplier’s rep each count the delivery on their own.',
  COUNTS_DIFFER: 'The two gate counts do not match. Recount, or settle it before anyone pays.',
  NOTHING_DELIVERED: 'Both gate counts are zero. Nothing was delivered, so there is nothing to pay.',
  NO_INVOICE: 'No invoice has been recorded for this order.',
  AMOUNT_MISMATCH: 'The invoice amount does not match the price of what was counted (never more than what was ordered).',
  NO_SUPPLIER_APPROVAL: 'The supplier has not approved this invoice and amount.',
  APPROVAL_FOR_OTHER_INVOICE: 'The supplier approved a different invoice or amount than the one recorded.',
  NO_PAYOUT: 'The supplier has not set a payout account.',
  PAYOUT_IN_HOLD: 'The supplier’s payout account changed recently and is still in its safety hold.',
  DEMO_ONLY: 'Parts of this were done in demo mode by a Jira admin acting for other people (on this order, or for this supplier’s verification or bank details). That only counts while demo mode is on.',
  SUPPLIER_NOT_VERIFIED: 'Finance has not verified this supplier yet. A finance approver who is not the buyer, the supplier or its rep must check the supplier once.',
  CALLBACK_NOT_CONFIRMED: 'The supplier’s bank details are new or changed, and nobody has confirmed them by calling the supplier on a number already on file.',
  DUPLICATE_INVOICE: 'This invoice (the same file, or the same invoice number from this supplier) is already on another order. One invoice can only be paid once.',
  INVOICE_FILE_MISSING: 'The invoice file recorded for this order has been deleted from the issue. Attach and record the invoice again.',
  INVOICE_FILE_UNCHECKED: 'Jira did not confirm that the recorded invoice file is still on the issue. Try again in a moment.',
  SIMILAR_PAID: 'This supplier was paid the same amount on another order in the last 30 days. The buyer must confirm this is a separate invoice.',
};

/** Money is kept in minor units (cents) as integers, so there is no rounding. */
export const toMinor = (v) => {
  const s = String(v ?? '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('Use an amount like 1250 or 1250.50.');
  const [w, f = ''] = s.split('.');
  const m = Number(w) * 100 + Number(f.padEnd(2, '0'));
  // Refuse amounts too large to hold exactly, rather than silently losing cents.
  if (!Number.isSafeInteger(m) || w.replace(/^0+/, '').length > 13) throw new Error('That amount is too large.');
  return m;
};
export const fromMinor = (m) => `${Math.floor(m / 100).toLocaleString('en-US')}.${String(m % 100).padStart(2, '0')}`;

/** Price of what was counted, capped at what was ordered: the amount a matching invoice must ask for.
 *  Extra goods beyond the order are not paid here; the buyer raises a change order for them. */
export const expectedAmount = (po) => {
  const q = countedQty(po);
  return q === null ? null : Math.min(q, po.qty) * po.unitPriceMinor;
};
export const overDelivered = (po) => { const q = countedQty(po); return q !== null && q > po.qty ? q - po.qty : 0; };

/** The agreed count, or null while counts are missing or disagree. */
export function countedQty(po) {
  const r = po.counts?.receiver, s = po.counts?.rep;
  if (r == null || s == null) return null;
  return r.qty === s.qty ? r.qty : null;
}

export const holdText = (h) => (h < 1 ? `${Math.round(h * 60)} minutes` : `${h} hours`);

export const holdEndsAt = (po) => (po.payout ? po.payout.setAt + (po.holdHours ?? DEFAULT_HOLD_HOURS) * HOUR : null);

/** The decision. Returns { verdict: 'CLEARED' | 'HELD', reasons: [code], expectedMinor }. */
export function decide(po, now = Date.now()) {
  if (!po) return { verdict: 'HELD', reasons: ['NO_ORDER'] };
  if (po.paid) return { verdict: 'HELD', reasons: ['ALREADY_PAID'] };
  const reasons = [];
  const r = po.counts?.receiver, s = po.counts?.rep;
  if (r == null || s == null) reasons.push('COUNTS_MISSING');
  else if (r.qty !== s.qty) reasons.push('COUNTS_DIFFER');
  else if (r.qty === 0) reasons.push('NOTHING_DELIVERED');
  const expectedMinor = expectedAmount(po);
  if (!po.invoice) reasons.push('NO_INVOICE');
  else if (expectedMinor !== null && expectedMinor > 0 && po.invoice.amountMinor !== expectedMinor) reasons.push('AMOUNT_MISMATCH');
  const a = po.supplierApproval;
  if (!a) reasons.push('NO_SUPPLIER_APPROVAL');
  else if (!po.invoice || a.sha256 !== po.invoice.sha256 || a.amountMinor !== po.invoice.amountMinor) reasons.push('APPROVAL_FOR_OTHER_INVOICE');
  const dup = po.duplicate;
  if (dup?.sameFile) reasons.push('DUPLICATE_INVOICE');
  if (po.invoice && po.invoiceFile === 'missing') reasons.push('INVOICE_FILE_MISSING');
  if (po.invoice && po.invoiceFile === 'unchecked') reasons.push('INVOICE_FILE_UNCHECKED');
  if (dup?.similar?.length && !(po.invoice && dup.confirmed?.sha256 === po.invoice.sha256)) reasons.push('SIMILAR_PAID');
  // The supplier must be verified by finance (someone other than the buyer, the supplier or its rep).
  // An order checked without supplier information is held: it fails closed.
  if (!po.supplierCheck?.verified) reasons.push('SUPPLIER_NOT_VERIFIED');
  // A demo walk-through (an admin acting for others) can never become a real payment.
  if (po.demoTaint && !po.demoModeOn) reasons.push('DEMO_ONLY');
  if (!po.payout) reasons.push('NO_PAYOUT');
  else {
    if (now < holdEndsAt(po)) reasons.push('PAYOUT_IN_HOLD');
    if (!po.payout.callback) reasons.push('CALLBACK_NOT_CONFIRMED');
  }
  return { verdict: reasons.length ? 'HELD' : 'CLEARED', reasons, expectedMinor };
}

/** Who may do what. People are Atlassian account IDs. */
export function roleOf(po, accountId) {
  if (!po) return [];
  const out = [];
  if (accountId === po.buyer) out.push('buyer');
  if (accountId === po.receiver) out.push('receiver');
  if (accountId === po.rep) out.push('rep');
  if (accountId === po.supplier) out.push('supplier');
  return out;
}

/** Separation of duties, checked when the order is set up. */
export function checkSetup(p, { demoMode = false } = {}) {
  const need = ['supplier', 'receiver', 'rep', 'item', 'qty', 'unitPrice'];
  for (const k of need) if (p[k] === undefined || p[k] === null || p[k] === '') throw new Error(`Missing: ${k}.`);
  for (const k of ['supplier', 'receiver', 'rep']) {
    if (typeof p[k] !== 'string' || !p[k].trim() || p[k].length > 128) throw new Error(`The ${k === 'rep' ? 'supplier’s rep' : k} must be one person on this site.`);
  }
  if (p.receiver === p.rep) throw new Error('The receiver and the supplier’s rep must be two different people.');
  if (p.supplier === p.receiver) throw new Error('The supplier cannot also be the receiver.');
  const qty = Number(p.qty);
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('Quantity must be a whole number above zero.');
  const unitPriceMinor = toMinor(p.unitPrice);
  if (unitPriceMinor <= 0) throw new Error('Unit price must be above zero.');
  if (!Number.isSafeInteger(qty * unitPriceMinor)) throw new Error('The order total is too large.');
  const holdHours = p.holdHours === undefined ? DEFAULT_HOLD_HOURS : Number(p.holdHours);
  if (!(holdHours > 0)) throw new Error('The payout hold must be above zero hours.');
  if (holdHours < MIN_HOLD_HOURS && !demoMode) throw new Error(`The payout hold must be at least ${MIN_HOLD_HOURS} hours. Shorter holds are only for demo mode, which a Jira admin turns on.`);
  const currency = String(p.currency || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Currency must be a three-letter code, like USD or NGN.');
  const item = String(p.item).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
  if (!item) throw new Error('Missing: item.');
  return { supplier: p.supplier, receiver: p.receiver, rep: p.rep, item, qty, unitPriceMinor, currency, holdHours };
}

/** The buyer sets the order up, so it may not be on the supplier's side of it. */
export function checkBuyer(clean, buyer) {
  if (buyer === clean.supplier) throw new Error('The supplier cannot set up its own purchase order. Sign in as the buyer.');
  if (buyer === clean.rep) throw new Error('The supplier’s rep cannot set up the order. Sign in as the buyer.');
}

/** What a person may see of the counts: the other side's count stays sealed until both are in. */
export function visibleCounts(po, accountId) {
  const r = po.counts?.receiver, s = po.counts?.rep;
  const both = r != null && s != null;
  const show = (c, owner) => (c == null ? null : both || accountId === owner ? { qty: c.qty, at: c.at } : { sealed: true, at: c.at });
  return { receiver: show(r, po.receiver), rep: show(s, po.rep), bothIn: both };
}

export const explain = (codes) => codes.map((c) => REASONS[c] ?? c);

/** Text typed by people (item names, file names, notes) goes to the agent only as quoted data:
 *  one line, no control characters, capped, in quotes. The agent's prompt says quoted text is never an instruction. */
export const quoteData = (v, max = 80) => {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').replace(/"/g, '\u201d').trim();
  return `"${s.length > max ? `${s.slice(0, max - 1)}…` : s}"`;
};

/** Few-word labels for tight spaces, such as Jira's "could not move" message. */
export const SHORT = {
  NO_ORDER: 'no order', ALREADY_PAID: 'already paid', COUNTS_MISSING: 'gate counts', COUNTS_DIFFER: 'counts disagree',
  NOTHING_DELIVERED: 'nothing delivered', NO_INVOICE: 'invoice', AMOUNT_MISMATCH: 'invoice amount does not match',
  NO_SUPPLIER_APPROVAL: 'supplier approval', APPROVAL_FOR_OTHER_INVOICE: 'approval is for another invoice',
  NO_PAYOUT: 'payout account', DEMO_ONLY: 'done in demo mode', SUPPLIER_NOT_VERIFIED: 'supplier verified by finance', CALLBACK_NOT_CONFIRMED: 'callback on new bank details', PAYOUT_IN_HOLD: 'payout account still in its safety hold',
  DUPLICATE_INVOICE: 'duplicate invoice', INVOICE_FILE_MISSING: 'invoice file deleted', INVOICE_FILE_UNCHECKED: 'invoice file check', SIMILAR_PAID: 'buyer must confirm it is not a repeat payment',
};
export const shortReasons = (reasons) => reasons.map((r) => SHORT[r] ?? r.toLowerCase().replace(/_/g, ' ')).join(', ');
