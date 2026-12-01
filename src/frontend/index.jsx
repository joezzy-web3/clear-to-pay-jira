import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Stack, Inline, Heading, Text, Strong, Button, Lozenge, SectionMessage, Textfield, Label,
  UserPicker, Select, User, Spinner, Checkbox, xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const card = xcss({ padding: 'space.150', borderRadius: 'border.radius.200', backgroundColor: 'elevation.surface.sunken' });
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '');

function Setup({ run, demoMode }) {
  const [f, setF] = useState({ currency: 'USD', holdHours: '72' });
  const set = (k) => (v) => setF((o) => ({ ...o, [k]: v }));
  return (
    <Stack space="space.150">
      <Text>Set up this purchase order. Payment clears only when finance has verified the supplier, the delivery is counted on both sides, the invoice matches what was counted, the supplier approves that exact invoice, and its bank details have waited out their hold and been confirmed by a callback.</Text>
      <Label labelFor="item">Item</Label>
      <Textfield id="item" placeholder="Bags of rice, 50 kg" onChange={(e) => set('item')(e.target.value)} />
      <Inline space="space.150">
        <Box><Label labelFor="qty">Quantity</Label><Textfield id="qty" placeholder="20" onChange={(e) => set('qty')(e.target.value)} /></Box>
        <Box><Label labelFor="price">Unit price</Label><Textfield id="price" placeholder="10.00" onChange={(e) => set('unitPrice')(e.target.value)} /></Box>
        <Box><Label labelFor="cur">Currency</Label><Textfield id="cur" defaultValue="USD" onChange={(e) => set('currency')(e.target.value)} /></Box>
      </Inline>
      <UserPicker label="Supplier (approves its own invoice, sets where it is paid)" name="supplier" onChange={(u) => set('supplier')(u?.id)} />
      <UserPicker label="Receiver (counts at the gate for you)" name="receiver" onChange={(u) => set('receiver')(u?.id)} />
      <UserPicker label="Supplier’s rep (counts at the gate for the supplier)" name="rep" onChange={(u) => set('rep')(u?.id)} />
      <Label labelFor="hold">Payout account hold</Label>
      <Select id="hold" defaultValue={{ label: '72 hours (recommended)', value: '72' }} onChange={(o) => set('holdHours')(o.value)}
        options={[{ label: '72 hours (recommended)', value: '72' }, { label: '24 hours', value: '24' }, ...(demoMode ? [{ label: '2 minutes (demo mode)', value: String(2 / 60) }] : [])]} />
      {demoMode ? <Text>Demo mode is on for this site, so a 2-minute hold is allowed for testing.</Text> : null}
      <Button appearance="primary" onClick={() => run('setup', f)}>Set up order</Button>
    </Stack>
  );
}

function Counts({ s, run }) {
  const [qty, setQty] = useState('');
  const me = s.roles.includes('receiver') ? 'receiver' : s.roles.includes('rep') ? 'rep' : null;
  const show = (c) => (c == null ? <Lozenge>waiting</Lozenge> : c.sealed ? <Lozenge appearance="inprogress">sealed</Lozenge> : <Lozenge appearance="success">{String(c.qty)}</Lozenge>);
  const differ = s.counts.bothIn && s.counts.receiver.qty !== s.counts.rep.qty;
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading as="h4">1. Blind counts at the gate</Heading>
        <Inline space="space.200"><Text>Receiver</Text>{show(s.counts.receiver)}<Text>Supplier’s rep</Text>{show(s.counts.rep)}</Inline>
        <Text>Each side counts on its own. Neither sees the other’s number until both are in.</Text>
        {me && s.counts[me] == null && !s.paid ? (
          <Inline space="space.100" alignBlock="end">
            <Box><Label labelFor="count">Your count</Label><Textfield id="count" placeholder={String(s.qty)} onChange={(e) => setQty(e.target.value)} /></Box>
            <Button appearance="primary" onClick={() => run('count', { qty })}>Seal my count</Button>
          </Inline>
        ) : null}
        {differ ? <SectionMessage appearance="warning"><Text>The counts differ: receiver {String(s.counts.receiver.qty)}, supplier’s rep {String(s.counts.rep.qty)}. Nothing can clear until a recount agrees.</Text></SectionMessage> : null}
        {differ && s.roles.includes('buyer') ? <Button onClick={() => run('resetCounts')}>Reset counts for a recount</Button> : null}
      </Stack>
    </Box>
  );
}

function Invoice({ s, attachments, run, isAdmin }) {
  const [pick, setPick] = useState(null);
  const [amount, setAmount] = useState('');
  const [invNo, setInvNo] = useState('');
  const kb = (n) => (n ? `${Math.max(1, Math.round(n / 1024))} KB` : '');
  const [replacing, setReplacing] = useState(false);
  const canEdit = !s.approval && !s.paid && (!s.invoice || replacing);
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading as="h4">2. Invoice and the supplier’s approval</Heading>
        {s.invoice ? (
          <Text><Strong>{s.invoice.file}</Strong> for {s.invoice.amount} {s.currency} · fingerprint {s.invoice.sha256.slice(0, 12)}…</Text>
        ) : <Text>No invoice recorded. Attach the supplier’s invoice to this issue, then record it here, or ask the Clear to Pay agent in Rovo.</Text>}
        {s.duplicate?.sameFile ? (
          <SectionMessage appearance="error" title="Duplicate invoice">
            <Text>{s.duplicate.sameKind === 'number' ? `Invoice number ${s.invoice?.number} from this supplier` : 'This exact file'} is already approved on {s.duplicate.sameFile}. One invoice can only be paid once. Replace it with the right invoice.</Text>
            {isAdmin && !s.paid ? <Button onClick={() => run('releaseClaim')}>Release it from {s.duplicate.sameFile} (admin)</Button> : null}
          </SectionMessage>
        ) : s.duplicate?.alsoOn?.length && !s.approval ? (
          <SectionMessage appearance="warning" title="Same invoice on another order">
            <Text>The same file or the same invoice number is also recorded on {s.duplicate.alsoOn.join(', ')}. Only one order can have it approved. If this order is the mistake, withdraw it here.</Text>
          </SectionMessage>
        ) : null}
        {!s.duplicate?.sameFile && s.duplicate?.similar?.length ? (
          <SectionMessage appearance={s.duplicate.confirmed ? 'information' : 'warning'} title={s.duplicate.confirmed ? 'Confirmed as a separate invoice' : 'Possible duplicate'}>
            <Text>This supplier was paid the same amount on {s.duplicate.similar.join(', ')} in the last 30 days.</Text>
            {!s.duplicate.confirmed && s.roles.includes('buyer') && !s.paid ? <Button onClick={() => run('confirmSeparate')}>It is a separate invoice</Button> : null}
          </SectionMessage>
        ) : null}
        {s.overDelivered ? <Text>{String(s.overDelivered)} more were counted than ordered. Only what was ordered is payable here; raise a change order for the extra.</Text> : null}
        {s.expected ? <Text>The counted delivery is worth <Strong>{s.expected} {s.currency}</Strong>. The invoice must ask for exactly that.</Text> : null}
        {canEdit ? (
          <Inline space="space.100" alignBlock="end">
            <Box xcss={{ minWidth: '240px' }}><Label labelFor="att">Attachment</Label><Select id="att" placeholder={attachments.length ? 'Pick the invoice file' : 'No files yet'} options={attachments.map((a) => ({ label: [a.filename, kb(a.size), a.created ? when(a.created) : '', a.by ? `by ${a.by}` : ''].filter(Boolean).join(' · '), value: a.id }))} onChange={(o) => setPick(o.value)} /></Box>
            <Box><Label labelFor="invno">Invoice number</Label><Textfield id="invno" placeholder="as printed, e.g. INV-0042" onChange={(e) => setInvNo(e.target.value)} /></Box>
            <Box><Label labelFor="amt">Invoice amount</Label><Textfield id="amt" placeholder={s.expected ?? s.orderTotal} onChange={(e) => setAmount(e.target.value)} /></Box>
            <Button appearance="primary" isDisabled={!pick || !amount || !invNo.trim()} onClick={async () => { await run('recordInvoice', { attachmentId: pick, amount, invoiceNumber: invNo }); setReplacing(false); }}>Record invoice</Button>
            <Button appearance="subtle" onClick={() => run('getState')}>Refresh files</Button>
          </Inline>
        ) : null}
        {s.approval ? <Text>✅ Approved by the supplier for <Strong>{s.approval.amount} {s.currency}</Strong>.</Text>
          : s.duplicate?.sameFile ? null
            : s.invoice && s.roles.includes('supplier') ? <Button appearance="primary" onClick={() => run('approve')}>Approve this invoice and amount</Button>
              : s.invoice ? <Text>Waiting for the supplier to approve this invoice and amount.</Text> : null}
        {s.invoice && !s.approval && !s.paid && !replacing ? (
          <Inline space="space.100">
            <Button appearance="subtle" onClick={() => setReplacing(true)}>Replace the invoice</Button>
            {s.roles.includes('buyer') ? <Button appearance="subtle" onClick={() => run('withdrawInvoice')}>Withdraw the invoice</Button> : null}
          </Inline>
        ) : null}
      </Stack>
    </Box>
  );
}

function Payout({ s, run }) {
  const [acct, setAcct] = useState('');
  const [name, setName] = useState('');
  const [called, setCalled] = useState(false);
  const inHold = s.payout && Date.now() < s.payout.holdEndsAt;
  const sc = s.supplierCheck ?? {};
  const canVerify = s.isApprover && !['buyer', 'supplier', 'rep'].some((r) => s.roles.includes(r));
  const canCall = (s.roles.includes('buyer') || s.isApprover) && !s.roles.includes('supplier') && !s.roles.includes('rep');
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading as="h4">3. Supplier and payout account</Heading>
        {sc.verified
          ? <Text>✅ Finance verified this supplier as <Strong>{sc.name}</Strong>{sc.at ? ` on ${when(sc.at)}` : ''}.</Text>
          : (
            <Stack space="space.050">
              <Inline space="space.100" alignBlock="center"><Text>Supplier to verify:</Text><User accountId={s.people?.supplier} /></Inline>
              <Text>Finance has not verified this supplier yet. A finance approver who is not the buyer, the supplier or its rep checks it once against the vendor file, and that covers all its orders.</Text>
            </Stack>
          )}
        {!sc.verified && canVerify && !s.paid ? (
          <Inline space="space.100" alignBlock="end">
            <Box xcss={{ minWidth: '240px' }}><Label labelFor="vname">Supplier’s legal name, as on your vendor file</Label><Textfield id="vname" onChange={(e) => setName(e.target.value)} /></Box>
            <Button appearance="primary" isDisabled={name.trim().length < 2} onClick={() => run('verifySupplier', { name })}>Verify supplier</Button>
          </Inline>
        ) : null}
        {s.payout ? <Text>Account {s.payout.account} · {inHold ? `in its safety hold until ${when(s.payout.holdEndsAt)}` : 'hold passed'} · {s.payout.callback ? 'callback confirmed' : 'callback not confirmed yet'}</Text> : <Text>No payout account yet. Only the supplier can set it, and it is used for all its orders.</Text>}
        {s.payout && !s.payout.callback && canCall && !s.paid ? (
          <Stack space="space.050">
            <Checkbox id="called" isChecked={called} onChange={() => setCalled(!called)} label={`I called the supplier on a number already on file (not one from an email or the invoice) and they confirmed the account ending ${s.payout.account.replace('…', '')}.`} />
            <Inline><Button appearance="primary" isDisabled={!called} onClick={() => run('confirmCallback')}>Confirm callback</Button></Inline>
          </Stack>
        ) : null}
        {s.roles.includes('supplier') && !s.paid ? (
          <Inline space="space.100" alignBlock="end">
            <Box><Label labelFor="acct">{s.payout ? 'Change account (restarts the hold on all your unpaid orders)' : 'Account number or IBAN'}</Label><Textfield id="acct" onChange={(e) => setAcct(e.target.value)} /></Box>
            <Button appearance="primary" isDisabled={!acct} onClick={() => run('setPayout', { account: acct })}>{s.payout ? 'Change' : 'Save'}</Button>
          </Inline>
        ) : null}
      </Stack>
    </Box>
  );
}

const ACT_OPTIONS = [
  { label: 'myself', value: 'self' },
  { label: 'the receiver', value: 'receiver' },
  { label: 'the supplier’s rep', value: 'rep' },
  { label: 'the supplier', value: 'supplier' },
  { label: 'finance (demo approver)', value: 'finance' },
];

const DONE = {
  withdrawInvoice: () => 'Invoice withdrawn. You can record the right one.',
  releaseClaim: () => 'Released. The other order lost this invoice and its approval, and both orders log it.',
  setup: () => 'Order set up. Next: the receiver and the supplier’s rep each count the delivery at the gate.',
  count: () => 'Your count is sealed. The other count stays hidden until both are in.',
  resetCounts: () => 'Counts cleared. Both sides count again.',
  recordInvoice: (s) => (s.duplicate?.sameFile
    ? `Held: this exact invoice is already approved on ${s.duplicate.sameFile}. One invoice can only be paid once. Replace or withdraw it below.`
    : s.duplicate?.alsoOn?.length
      ? `Recorded, but careful: this exact file is also recorded on ${s.duplicate.alsoOn.join(', ')}. Only one order can have it approved. If this order is the mistake, withdraw it below.`
      : `Invoice recorded and fingerprinted (${s.invoice?.sha256?.slice(0, 12)}…). Next: the supplier approves the invoice and amount.`),
  approve: (s) => (s.payout ? 'Invoice approved. Anyone can now ask for payment.' : 'Invoice approved. Next: set the payout account below.'),
  setPayout: (s) => `Payout account saved. Payment can clear after the safety hold ends (${when(s.payout?.holdEndsAt)}) and the buyer or finance confirms it by calling you on a number they already have.`,
  verifySupplier: (s) => `Supplier verified as ${s.supplierCheck?.name}. This covers all of its orders.`,
  confirmCallback: () => 'Callback confirmed and recorded on the issue.',
  cancel: () => 'Order cancelled. You can set up a new one.',
  requestPayment: (s) => (s.paid ? 'Cleared to pay. A comment and the cleared-to-pay label were added to this issue.' : 'Held. The checks still failing are listed under step 4.'),
};

function Progress({ s }) {
  const steps = [
    ['Supplier verified', Boolean(s.supplierCheck?.verified)],
    ['Counts agree', s.expected !== null && s.expected !== undefined],
    ['Invoice matches', Boolean(s.invoice && s.expected && s.invoice.amount === s.expected && !s.duplicate?.sameFile)],
    ['Supplier approved', Boolean(s.approval && s.invoice && s.approval.sha256 === s.invoice.sha256)],
    ['Bank details checked', Boolean(s.payout && Date.now() >= s.payout.holdEndsAt && s.payout.callback)],
  ];
  const done = steps.filter(([, ok]) => ok).length;
  return (
    <Inline space="space.075" alignBlock="center" shouldWrap>
      {steps.map(([label, ok], i) => (
        <Inline key={label} space="space.075" alignBlock="center">
          <Lozenge appearance={ok || s.paid ? 'success' : 'default'}>{ok || s.paid ? '✓ ' : `${i + 1}. `}{label}</Lozenge>
          {i < steps.length - 1 ? <Text>›</Text> : null}
        </Inline>
      ))}
      <Text>{s.paid ? 'Paid' : `${done} of ${steps.length}`}</Text>
    </Inline>
  );
}

function App() {
  const [st, setSt] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [done, setDone] = useState(null);
  const [trail, setTrail] = useState(null);
  const [trailCursor, setTrailCursor] = useState(null);
  const [actAs, setActAs] = useState('self');
  const run = async (name, payload, as = actAs) => {
    setBusy(true); setErr(null); setDone(null);
    const body = { ...(payload ?? {}), actAs: as };
    let r; try { r = await invoke(name, body); } catch (e) { r = { ok: false, error: `The app could not be reached: ${e?.message ?? e}` }; }
    if (r.ok) { setSt(r); setDone(DONE[name]?.(r.state) ?? null); } else {
      setErr(r.error);
      // A refused change can still have learned something (a duplicate, say): show the order as it is now.
      try { const fresh = await invoke('getState', { actAs: as }); if (fresh?.ok) setSt(fresh); } catch { /* keep the old view */ }
    }
    setBusy(false);
  };
  const switchTo = (as) => { setActAs(as); run('getState', {}, as); };
  useEffect(() => { run('getState'); }, []);
  if (!st) return err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : <Spinner />;
  const s = st.state;
  return (
    <Stack space="space.200">
      {err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : null}
      {done ? <SectionMessage appearance={/^(Held|Recorded, but)/.test(done) ? 'warning' : 'success'}><Text>{done}</Text></SectionMessage> : null}
      {!s.exists ? <Setup run={run} demoMode={st.settings?.demoMode} /> : (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={s.paid ? 'success' : s.decision.verdict === 'CLEARED' ? 'success' : 'moved'} isBold>{s.paid ? 'Cleared to pay' : s.decision.verdict === 'CLEARED' ? 'Ready: would clear' : 'Held until the checks pass'}</Lozenge>
            <Text>{String(s.qty)} × {s.item} at {s.unitPrice} {s.currency} · total {s.orderTotal} {s.currency}</Text>
          </Inline>
          {s.holdHours < 24 ? <Lozenge appearance="new">Demo mode</Lozenge> : null}
          {st.settings?.demoMode && st.isAdmin ? (
            <Box xcss={xcss({ padding: 'space.100', borderRadius: 'border.radius', backgroundColor: 'color.background.discovery' })}>
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text><Strong>Demo walk-through:</Strong> act as</Text>
                <Box xcss={xcss({ minWidth: '220px' })}>
                  <Select inputId="actas" value={ACT_OPTIONS.find((o) => o.value === actAs)} options={ACT_OPTIONS} onChange={(o) => switchTo(o.value)} />
                </Box>
                <Text>Each action is logged as done by an admin acting for that person, and none of it counts once demo mode is off.</Text>
              </Inline>
            </Box>
          ) : null}
          <Progress s={s} />
          {st.actingAs ? <Lozenge appearance="new">Acting as {ACT_OPTIONS.find((o) => o.value === st.actingAs)?.label}</Lozenge> : null}
          <Text>You are: <Strong>{[...s.roles.map((r) => ({ buyer: 'the buyer', receiver: 'the receiver', rep: 'the supplier’s rep', supplier: 'the supplier' })[r]), ...(s.isApprover ? ['a finance approver'] : [])].join(' and ') || 'viewing only'}</Strong></Text>
          {s.isApprover && !s.supplierCheck?.verified && !['buyer', 'supplier', 'rep'].some((r) => s.roles.includes(r)) ? <SectionMessage appearance="information"><Text>Finance: this supplier is not verified yet. Check it against your vendor file in step 3 below.</Text></SectionMessage> : null}
          <Inline space="space.200"><Text>Supplier</Text><User accountId={s.people.supplier} /><Text>Receiver</Text><User accountId={s.people.receiver} /><Text>Rep</Text><User accountId={s.people.rep} /></Inline>
          {s.roles.includes('buyer') && !s.counts.receiver && !s.counts.rep && !s.invoice ? <Button appearance="subtle" onClick={() => run('cancel')}>Cancel this order</Button> : null}
          <Counts s={s} run={run} />
          <Invoice s={s} attachments={st.attachments} run={run} isAdmin={st.isAdmin} />
          <Payout s={s} run={run} />
          {!s.paid ? (
            <Box xcss={card}>
              <Stack space="space.100">
                <Heading as="h4">4. Ask for payment</Heading>
                {s.decision.reasons.length ? s.decision.explained.map((r) => <Text key={r}>• {r}</Text>) : <Text>Every check passes.</Text>}
                <Inline space="space.100" alignBlock="end">
                  <Box><Label labelFor="note">Note (optional)</Label><Textfield id="note" placeholder="e.g. urgent, CFO approved" onChange={(e) => setNote(e.target.value)} /></Box>
                  <Button appearance="primary" isDisabled={busy} onClick={() => run('requestPayment', { note })}>Ask for payment</Button>
                </Inline>
                <Text>Anyone can ask. Only the checks decide. A note is recorded, never counted as approval.</Text>
              </Stack>
            </Box>
          ) : null}
          <Stack space="space.050">
            <Heading as="h4">Audit trail</Heading>
            {(trail ?? s.log.slice(0, 8)).map((l, i) => <Text key={`${l.at}-${i}`}>{when(l.at)} · {l.what}</Text>)}
            {trail === null ? <Inline><Button appearance="subtle" onClick={async () => { let r; try { r = await invoke('getLog'); } catch { r = null; } if (r?.ok) { setTrail(r.entries); setTrailCursor(r.nextCursor); } }}>Show the full audit trail</Button></Inline>
              : trailCursor ? <Inline><Button appearance="subtle" onClick={async () => { let r; try { r = await invoke('getLog', { cursor: trailCursor }); } catch { r = null; } if (r?.ok) { setTrail([...trail, ...r.entries]); setTrailCursor(r.nextCursor); } }}>Show older entries</Button></Inline> : null}
          </Stack>
        </Stack>
      )}
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
