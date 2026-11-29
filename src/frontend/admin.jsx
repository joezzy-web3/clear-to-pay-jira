import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Heading, Text, Strong, Toggle, Label, SectionMessage, Spinner, Inline, Button, UserPicker, User, Box, xcss } from '@forge/react';
import { invoke } from '@forge/bridge';

const row = xcss({ padding: 'space.100', borderRadius: 'border.radius', backgroundColor: 'color.background.neutral.subtle', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid' });
const when = (t) => (t ? new Date(t).toLocaleString() : '');
const ids = (v) => (Array.isArray(v) ? v.map((x) => x.id) : v?.id ? [v.id] : []);

function Admin() {
  const [st, setSt] = useState(null);
  const [suppliers, setSuppliers] = useState(null);
  const [pick, setPick] = useState(null);
  const [err, setErr] = useState(null);
  const [saved, setSaved] = useState(null);
  const call = async (name, payload) => {
    setErr(null); setSaved(null);
    let r; try { r = await invoke(name, payload); } catch (e) { r = { ok: false, error: `The app could not be reached: ${e?.message ?? e}` }; }
    if (!r.ok) { setErr(r.error); return null; }
    return r;
  };
  const load = async () => {
    const r = await call('getSettings');
    if (r) setSt(r);
    const l = await call('listSuppliers');
    if (l) setSuppliers(l.suppliers);
  };
  useEffect(() => { load(); }, []);
  if (!st) return err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : <Spinner />;
  const on = st.settings.demoMode;
  const approvers = st.settings.approvers ?? [];
  return (
    <Stack space="space.300">
      {err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : null}
      {saved ? <SectionMessage appearance="success"><Text>{saved}</Text></SectionMessage> : null}

      <Stack space="space.100">
        <Heading as="h3">Finance approvers</Heading>
        <Text>Finance approvers verify each supplier once, and can confirm bank-detail callbacks. On any order, the buyer, the supplier and its rep can never verify that supplier, so pick people outside purchasing.</Text>
        {approvers.length ? <Inline space="space.100" shouldWrap>{approvers.map((a) => <User key={a} accountId={a} />)}</Inline> : <Text>No finance approvers yet, so no supplier can be verified and no order can clear.</Text>}
        <Box xcss={xcss({ maxWidth: '480px' })}>
          <UserPicker name="approvers" label="Choose finance approvers" isMulti defaultValue={approvers} onChange={(v) => setPick(ids(v))} />
        </Box>
        <Inline><Button appearance="primary" isDisabled={!pick} onClick={async () => { const r = await call('setApprovers', { approvers: pick }); if (r) { setSt(r); setPick(null); setSaved('Finance approvers saved.'); } }}>Save approvers</Button></Inline>
      </Stack>

      <Stack space="space.100">
        <Heading as="h3">Supplier register</Heading>
        <Text>One record per supplier: who finance verified it as, and its one payout account. A bank change on any order restarts the hold on all of that supplier’s unpaid orders and needs a new callback.</Text>
        {!suppliers ? <Spinner /> : !suppliers.length ? <Text>No suppliers yet. They appear here when an order names them.</Text> : suppliers.map((p) => (
          <Box key={p.accountId} xcss={row}>
            <Inline space="space.200" alignBlock="center" shouldWrap spread="space-between">
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center"><User accountId={p.accountId} />{p.name ? <Text>as <Strong>{p.name}</Strong></Text> : null}</Inline>
                <Text>{p.verifiedAt ? `Verified ${when(p.verifiedAt)}` : 'Not verified'} · {p.payout ? `account ${p.payout.account}, ${p.payout.callback ? 'callback confirmed' : 'callback not confirmed'}` : 'no payout account'} · {p.orders} order{p.orders === 1 ? '' : 's'}</Text>
              </Stack>
              {p.verifiedAt ? <Button appearance="subtle" onClick={async () => { const r = await call('unverifySupplier', { supplier: p.accountId }); if (r) { setSuppliers(r.suppliers); setSaved('Verification removed. That supplier’s orders are held until finance verifies it again.'); } }}>Remove verification</Button> : null}
            </Inline>
          </Box>
        ))}
      </Stack>

      <Stack space="space.100">
        <Heading as="h3">Demo mode</Heading>
        <Text>A changed payout account must normally wait at least 24 hours before anyone can be paid. Demo mode allows a 2-minute hold so you can try the whole flow in one sitting.</Text>
        <Inline space="space.100" alignBlock="center">
          <Toggle id="demo" isChecked={on} isDisabled={!st.isAdmin} onChange={async () => { const r = await call('setDemoMode', { on: !on }); if (r) setSt(r); }} />
          <Label labelFor="demo">{on ? 'Demo mode is on' : 'Demo mode is off'}</Label>
        </Inline>
        {on ? <SectionMessage appearance="warning"><Text>Turn this off before real use. Short holds only count while demo mode is on.</Text></SectionMessage> : null}
      </Stack>
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><Admin /></React.StrictMode>);
