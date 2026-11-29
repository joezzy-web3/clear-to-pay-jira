// In-memory stand-ins for Forge storage and the Jira REST API, so service.js can be tested.
// Every storage call yields to the event loop first, so tests can interleave two requests.
const tick = () => new Promise((r) => setImmediate(r));

export function makeFakes() {
  const store = new Map();
  const calls = [];
  const files = new Map(); // issueKey -> [{ id, filename, bytes }]
  const props = new Map(); // issueKey -> clear-to-pay issue property
  // Enough of @forge/kvs queries for prefix listing.
  const WhereConditions = { beginsWith: (v) => ({ condition: 'BEGINS_WITH', values: [v] }) };
  const query = () => {
    let prefix = ''; let lim = 100; let start = 0;
    const b = {
      where(_p, c) { prefix = c.values[0]; return b; },
      limit(n) { lim = n; return b; },
      cursor(c) { start = Number(c) || 0; return b; },
      async getMany() {
        await tick();
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
        const page = keys.slice(start, start + lim);
        return { results: page.map((key) => ({ key, value: JSON.parse(JSON.stringify(store.get(key))) })), nextCursor: start + lim < keys.length ? String(start + lim) : undefined };
      },
    };
    return b;
  };
  const kvs = {
    query,
    async get(k) { await tick(); const v = store.get(k); return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
    async set(k, v, opts) {
      await tick();
      if (opts?.keyPolicy === 'FAIL_IF_EXISTS' && store.has(k)) throw new Error('KEY_ALREADY_EXISTS');
      store.set(k, JSON.parse(JSON.stringify(v)));
    },
    async delete(k) { await tick(); store.delete(k); },
  };
  const ok = (body) => ({ ok: true, status: 200, json: async () => body, arrayBuffer: async () => body });
  const requestJira = async (url, init = {}) => {
    await tick();
    calls.push({ url, method: init.method ?? 'GET', body: init.body });
    let m;
    if ((m = url.match(/\/rest\/api\/3\/attachment\/content\/(\w+)/))) {
      for (const list of files.values()) { const f = list.find((x) => x.id === m[1]); if (f) return ok(new TextEncoder().encode(f.bytes).buffer); }
      return { ok: false, status: 404 };
    }
    if ((m = url.match(/\/rest\/api\/3\/attachment\/(\w+)$/))) {
      for (const list of files.values()) { const f = list.find((x) => x.id === m[1]); if (f) return ok({ id: f.id, filename: f.filename }); }
      return { ok: false, status: 404 };
    }
    if ((m = url.match(/\/rest\/api\/3\/issue\/([A-Z0-9_]+-\d+)\?fields=attachment/))) {
      return ok({ fields: { attachment: (files.get(m[1]) ?? []).map((f) => ({ id: f.id, filename: f.filename, size: f.bytes.length, created: 'now' })) } });
    }
    if ((m = url.match(/\/rest\/api\/3\/issue\/([A-Z0-9_]+-\d+)\/properties\/([\w-]+)$/))) {
      if ((init.method ?? 'GET') === 'PUT') props.set(m[1], JSON.parse(init.body));
      if (init.method === 'DELETE') props.delete(m[1]);
      return ok({});
    }
    if (/\/rest\/api\/3\/search\/jql$/.test(url)) {
      const issues = [...props.entries()].map(([key, value]) => ({ key, fields: { summary: `Order ${key}` }, properties: { 'clear-to-pay': value } }));
      return ok({ issues });
    }
    if (/\/rest\/api\/3\/user\?accountId=/.test(url)) return ok({ accountId: 'x', active: true, accountType: 'atlassian' });
    if (/\/rest\/api\/3\/mypermissions/.test(url)) return ok({ permissions: { ADMINISTER: { havePermission: true } } });
    return ok({ fields: { summary: 'An issue' } });
  };
  const api = { asUser: () => ({ requestJira }), asApp: () => ({ requestJira }) };
  const route = (strings, ...vals) => strings.reduce((s, x, i) => s + x + (i < vals.length ? encodeURIComponent(vals[i]) : ''), '');
  return { store, calls, files, props, kvs, api, route, WhereConditions };
}

/** Finance verifies supplier S, the supplier sets its account, the buyer confirms the callback, and the hold has passed. */
export async function passSupplierChecks(f, svc, key, { aged = true } = {}) {
  if (!(f.store.get('settings')?.approvers ?? []).includes('F')) await svc.setApprovers('ADMIN', ['F']);
  if (!f.store.get('supplier:S')?.verifiedAt) await svc.verifySupplier(key, 'F', 'Rice Ltd');
  if (!f.store.get('supplier:S')?.payout) await svc.setPayout(key, 'S', '0123456789');
  if (!f.store.get('supplier:S').payout.callback) await svc.confirmCallback(key, 'B');
  if (aged) { const r = f.store.get('supplier:S'); r.payout.setAt = Math.min(r.payout.setAt, Date.now() - 25 * 3_600_000); f.store.set('supplier:S', r); }
}
