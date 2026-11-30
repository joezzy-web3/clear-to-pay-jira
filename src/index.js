// Entry points. `handler` serves the issue panel; the other exports are Rovo actions,
// also exposed as MCP tools. They all go through service.js and the rules in rules.js.
import * as ResolverPkg from '@forge/resolver';
// Works whichever way the bundler wraps this CommonJS package.
const Resolver = typeof ResolverPkg.default === 'function' ? ResolverPkg.default : ResolverPkg.default?.default ?? ResolverPkg;
import * as svc from './service.js';
import { decide, explain, fromMinor, expectedAmount, quoteData, shortReasons } from './rules.js';

const resolver = new Resolver();
const issueOf = (req) => { const k = req.context.extension?.issue?.key; if (!k) throw new svc.UserError('Open this from a Jira issue.'); return k; };
const wrap = (fn) => async (req) => {
  try { return { ok: true, ...(await fn(req)) }; } catch (e) { return { ok: false, error: e instanceof svc.UserError ? e.message : 'Something went wrong. Try again.' }; }
};
const state = async (key, accountId) => {
  const settings = await svc.getSettings();
  // A missing attachment list must never hide the order or a decision just made.
  const attachments = await svc.attachments(key).catch(() => []);
  const view = await svc.viewOf(key, accountId);
  // Asked only when it matters: admins can release a held invoice, and act for others in demo mode.
  const isAdmin = view?.duplicate?.sameFile || settings.demoMode ? await svc.isJiraAdmin().catch(() => false) : false;
  return { state: view, attachments, settings: { demoMode: settings.demoMode }, isAdmin };
};

// ---------- who is acting ----------
// Normally the signed-in person. Only while demo mode is on, a Jira admin may act for one of the
// order's people (or as a demo finance approver), so one person can walk through the whole story.
// The server checks this on every call; the audit trail tags each such action, and anything done
// this way is held once demo mode is turned off.
const ROLE_FIELD = { receiver: 'receiver', rep: 'rep', supplier: 'supplier' };
async function actorOf(req) {
  const real = req.context.accountId;
  const as = req.payload?.actAs;
  if (!as || as === 'self') return { id: real, demo: null };
  if (!['receiver', 'rep', 'supplier', 'finance'].includes(as)) throw new svc.UserError('Unknown role to act as.');
  if (!(await svc.getSettings()).demoMode) throw new svc.UserError('Acting for someone else only works while demo mode is on.');
  if (!(await svc.isJiraAdmin())) throw new svc.UserError('Only a Jira admin can act for someone else, and only in demo mode.');
  if (as === 'finance') return { id: svc.DEMO_FINANCE, demo: { by: real, as } };
  const po = await svc.load(issueOf(req));
  const id = po?.[ROLE_FIELD[as]];
  if (!id) throw new svc.UserError('Set up the order first, then act for one of its people.');
  return { id, demo: { by: real, as } };
}
/** Runs a panel action as the acting person (see actorOf), then returns the order as that person sees it. */
const acting = (fn) => wrap(async (req) => {
  const a = await actorOf(req);
  const go = async () => { await fn(req, a.id); return state(issueOf(req), a.id); };
  return { ...(a.demo ? await svc.demoActor.run(a.demo, go) : await go()), actingAs: a.demo?.as ?? null };
});

resolver.define('getState', acting(async () => {}));
// Setting up is always done by the signed-in person: they are the buyer.
resolver.define('setup', wrap(async (req) => { await svc.setup(issueOf(req), req.context.accountId, req.payload); return state(issueOf(req), req.context.accountId); }));
resolver.define('cancel', acting((req, id) => svc.cancelOrder(issueOf(req), id)));
resolver.define('count', acting((req, id) => svc.submitCount(issueOf(req), id, req.payload.qty)));
resolver.define('resetCounts', acting((req, id) => svc.resetCounts(issueOf(req), id)));
resolver.define('recordInvoice', acting((req, id) => svc.recordInvoice(issueOf(req), id, req.payload)));
resolver.define('approve', acting((req, id) => svc.approveInvoice(issueOf(req), id)));
resolver.define('verifySupplier', acting((req, id) => svc.verifySupplier(issueOf(req), id, req.payload?.name)));
resolver.define('confirmCallback', acting((req, id) => svc.confirmCallback(issueOf(req), id)));
resolver.define('getLog', wrap(async (req) => { await svc.assertCanSee(issueOf(req)); return svc.fullLog(issueOf(req), req.payload?.cursor); }));
resolver.define('withdrawInvoice', acting((req, id) => svc.withdrawInvoice(issueOf(req), id)));
resolver.define('releaseClaim', wrap(async (req) => { await svc.releaseClaim(issueOf(req), req.context.accountId); return state(issueOf(req), req.context.accountId); }));
resolver.define('confirmSeparate', acting((req, id) => svc.confirmSeparate(issueOf(req), id)));
resolver.define('setPayout', acting((req, id) => svc.setPayout(issueOf(req), id, req.payload.account)));
resolver.define('requestPayment', wrap(async (req) => {
  const a = await actorOf(req);
  const go = async () => ({ decision: await svc.requestPayment(issueOf(req), a.id, req.payload?.note), ...(await state(issueOf(req), a.id)) });
  return { ...(a.demo ? await svc.demoActor.run(a.demo, go) : await go()), actingAs: a.demo?.as ?? null };
}));

export const handler = resolver.getDefinitions();

// ---------- admin page (Jira admins only) ----------
const admin = new Resolver();
admin.define('getSettings', wrap(async () => ({ settings: await svc.getSettings(), isAdmin: await svc.isJiraAdmin() })));
admin.define('setApprovers', wrap(async (req) => ({ settings: await svc.setApprovers(req.context.accountId, req.payload?.approvers), isAdmin: true })));
admin.define('listSuppliers', wrap(async () => ({ suppliers: await svc.listSuppliers() })));
admin.define('unverifySupplier', wrap(async (req) => { await svc.unverifySupplier(req.context.accountId, req.payload?.supplier); return { suppliers: await svc.listSuppliers() }; }));
admin.define('setDemoMode', wrap(async (req) => ({ settings: await svc.setDemoMode(req.context.accountId, req.payload?.on), isAdmin: true })));
admin.define('rebuildIndex', wrap(async () => ({ synced: await svc.syncAll() })));
export const adminHandler = admin.getDefinitions();

// ---------- F5: Money on hold dashboard ----------
const dash = new Resolver();
dash.define('getDashboard', wrap(async () => ({ ...(await svc.dashboard()), isAdmin: await svc.isJiraAdmin().catch(() => false) })));
dash.define('rebuildIndex', wrap(async () => ({ synced: await svc.syncAll() })));
export const dashboardHandler = dash.getDefinitions();

// ---------- Rovo actions / MCP tools ----------
// Each answers in plain text. They run with the asking user's view of Jira.
// The caller comes only from the function's context argument, where Forge puts it. Action inputs can be
// made up by the model or an MCP client, so they never decide who is asking.
const accountOf = (payload, ctx) => ctx?.principal?.accountId ?? null;
const text = (fn) => async (payload, ctx) => {
  try { return await fn(payload, ctx); } catch (e) { return e instanceof svc.UserError ? `VERDICT: NOT DONE\nCould not do that: ${e.message}` : 'VERDICT: NOT DONE\nSomething went wrong. Try again.'; }
};
/** Actions that change an order must know who is asking, so the audit trail and role checks are real. */
const callerOf = (payload, ctx) => accountOf(payload, ctx) ?? (() => {
  // Field names only, never values: shows in forge logs if Rovo ever puts the caller elsewhere.
  console.warn('Clear to Pay: no caller in context. Context fields:', Object.keys(ctx ?? {}).join(', '), '| principal fields:', Object.keys(ctx?.principal ?? {}).join(', '));
  throw new svc.UserError('I could not tell who is asking, so I will not change this order. Use the Clear to Pay panel on the issue.'); })();

export const getOrder = text(async (payload) => {
  const key = svc.checkIssueKey(payload.issueKey);
  await svc.assertCanSee(key);
  return svc.summaryOf(key);
});

export const checkInvoice = text(async (payload) => {
  const key = svc.checkIssueKey(payload.issueKey);
  await svc.assertCanSee(key);
  const po = await svc.load(key);
  if (!po) return `${key} has no Clear to Pay order yet.`;
  const exp = expectedAmount(po);
  const d = decide(await svc.evaluated(po));
  const match = !po.invoice ? 'No invoice is recorded yet.'
    : exp === null ? `Invoice asks for ${fromMinor(po.invoice.amountMinor)} ${po.currency}; the counted value is not known until both gate counts are in and agree.`
      : po.invoice.amountMinor === exp ? `Three-way match: order, counted delivery and invoice agree at ${fromMinor(exp)} ${po.currency}.`
        : `Three-way match FAILS: the invoice asks for ${fromMinor(po.invoice.amountMinor)} ${po.currency}, but what was counted is worth ${fromMinor(exp)} ${po.currency}.`;
  return `VERDICT IF PAYMENT WERE ASKED NOW: ${d.verdict}\n${match}\nIf payment were requested now: ${d.verdict}${d.reasons.length ? ` — ${explain(d.reasons).join(' ')}` : '.'}\nI can record and check invoices, but I cannot approve or release a payment: only the rules can.`;
});

export const recordInvoice = text(async (payload, ctx) => {
  const key = svc.checkIssueKey(payload.issueKey);
  await svc.assertCanSee(key);
  const po = await svc.recordInvoice(key, callerOf(payload, ctx), { filename: payload.filename, attachmentId: payload.attachmentId, amount: payload.amount, invoiceNumber: payload.invoiceNumber });
  return `VERDICT: RECORDED\nRecorded ${quoteData(po.invoice.file)} for ${fromMinor(po.invoice.amountMinor)} ${po.currency} on ${key} (fingerprint ${po.invoice.sha256.slice(0, 12)}…). Next, the supplier approves this exact invoice from the Clear to Pay panel.`;
});

export const requestPayment = text(async (payload, ctx) => {
  const key = svc.checkIssueKey(payload.issueKey);
  await svc.assertCanSee(key);
  const d = await svc.requestPayment(key, callerOf(payload, ctx), payload.note);
  if (d.paidAt) return `VERDICT: ALREADY CLEARED\n${key} was already cleared to pay on ${new Date(d.paidAt).toISOString().slice(0, 10)}. It cannot be paid twice, and nothing was changed.`;
  return d.verdict === 'CLEARED'
    ? await (async () => {
      const po = await svc.load(key);
      return `VERDICT: CLEARED\n${key} is cleared to pay ${fromMinor(po.invoice.amountMinor)} ${po.currency} to the supplier’s payout account ${po.paid.account}. Every check passed: finance verified the supplier, the receiver and the supplier’s rep both counted ${po.counts.receiver.qty}, the invoice ${quoteData(po.invoice.file)} matches what was counted, the supplier approved that exact invoice (fingerprint ${po.invoice.sha256.slice(0, 12)}…), and the payout account waited out its safety hold and was confirmed by callback. ${d.note ?? 'A comment and the cleared-to-pay label were added to the issue.'}`;
    })()
    : `VERDICT: HELD\n${key} cannot be paid yet. ${explain(d.reasons).join(' ')} ${payload.note ? 'The decision and your note are recorded on the issue.' : 'The decision is recorded on the issue.'} A note or someone’s say-so is not an approval: only the checks above can clear it.`;
});

// ---------- workflow validator ----------
// Added by a Jira admin to a transition (usually "to Done"). Jira itself then refuses to close a
// purchase order that Clear to Pay has not cleared, wherever the move comes from: the board, the
// issue view, automation or the API. Work items without a Clear to Pay order are not affected.
export const validate = async (event) => {
  const key = event?.issue?.key;
  try {
    const po = key ? await svc.load(key) : null;
    if (!po) return { result: true };
    if (po.paid) return { result: true };
    const d = decide(await svc.evaluated(po));
    return {
      result: false,
      errorMessage: `Clear to Pay: ${key} is not cleared to pay yet. Still needed: ${shortReasons(d.reasons)}. Open the Clear to Pay panel for details.`.slice(0, 1000),
    };
  } catch {
    // If the check itself cannot run, keep the order open rather than wave it through.
    return { result: false, errorMessage: `Clear to Pay could not check ${key ?? 'this work item'} right now. Try again in a moment.` };
  }
};
