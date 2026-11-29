import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Stack, Inline, Heading, Text, Strong, Button, Lozenge, SectionMessage, Spinner, Link, HorizontalBarChart, DynamicTable, xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const tile = xcss({ padding: 'space.200', borderRadius: 'border.radius.200', backgroundColor: 'color.background.neutral.subtle', borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', minWidth: '180px' });
const heldTile = xcss({ padding: 'space.200', borderRadius: 'border.radius.200', backgroundColor: 'color.background.warning', minWidth: '260px' });
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const LOZ = { HELD: 'moved', READY: 'inprogress', PAID: 'success' };
const WORD = { HELD: 'Held', READY: 'Ready to pay', PAID: 'Paid' };

function Dashboard() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState(null);
  const [note, setNote] = useState(null);
  const call = async (name) => {
    setErr(null);
    let r; try { r = await invoke(name); } catch (e) { r = { ok: false, error: `The app could not be reached: ${e?.message ?? e}` }; }
    if (!r.ok) { setErr(r.error); return null; }
    return r;
  };
  const load = async () => { const r = await call('getDashboard'); if (r) setD(r); };
  useEffect(() => { load(); }, []);
  if (!d) return err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : <Spinner />;

  const currencies = Object.keys(d.totals);
  const held = d.orders.filter((o) => o.verdict === 'HELD');
  const others = d.orders.filter((o) => o.verdict !== 'HELD');
  const row = (o) => ({
    key: o.key,
    cells: [
      { key: 'k', content: <Link href={`/browse/${o.key}`}>{o.key}</Link> },
      { key: 's', content: <Text>{o.summary}</Text> },
      { key: 'a', content: <Text>{o.amountText} {o.currency}</Text> },
      { key: 'v', content: <Lozenge appearance={LOZ[o.verdict]}>{WORD[o.verdict]}</Lozenge> },
      { key: 'r', content: <Text>{o.verdict === 'HELD' ? o.reasonsText : o.verdict === 'PAID' ? `Paid ${when(o.paidAt)}` : 'Every check passed'}</Text> },
    ],
  });
  const head = { cells: [{ key: 'k', content: 'Order' }, { key: 's', content: 'What' }, { key: 'a', content: 'Amount' }, { key: 'v', content: 'Status' }, { key: 'r', content: 'Still needed' }] };

  return (
    <Stack space="space.300">
      {err ? <SectionMessage appearance="error"><Text>{err}</Text></SectionMessage> : null}
      {note ? <SectionMessage appearance="success"><Text>{note}</Text></SectionMessage> : null}

      <Inline space="space.200" shouldWrap alignBlock="stretch">
        <Box xcss={heldTile}>
          <Stack space="space.050">
            <Text>Held until the checks pass</Text>
            {currencies.length ? currencies.map((c) => <Heading key={c} as="h1">{d.totals[c].HELD} {c}</Heading>) : <Heading as="h1">0.00</Heading>}
            <Text>{d.counts.HELD} order{d.counts.HELD === 1 ? '' : 's'}. Nobody can talk this money out: only the checks release it.</Text>
          </Stack>
        </Box>
        <Box xcss={tile}>
          <Stack space="space.050">
            <Text>Ready to pay</Text>
            {currencies.map((c) => <Heading key={c} as="h3">{d.totals[c].READY} {c}</Heading>)}
            <Text>{d.counts.READY} order{d.counts.READY === 1 ? '' : 's'}</Text>
          </Stack>
        </Box>
        <Box xcss={tile}>
          <Stack space="space.050">
            <Text>Paid</Text>
            {currencies.map((c) => <Heading key={c} as="h3">{d.totals[c].PAID} {c}</Heading>)}
            <Text>{d.counts.PAID} order{d.counts.PAID === 1 ? '' : 's'}</Text>
          </Stack>
        </Box>
        <Box xcss={tile}>
          <Stack space="space.050">
            <Text>Duplicate invoices caught</Text>
            <Heading as="h3">{String(d.duplicates)}</Heading>
            <Text>same file or same invoice number</Text>
          </Stack>
        </Box>
      </Inline>

      {d.reasons.length ? (
        <Stack space="space.100">
          <Heading as="h3">Why money is held</Heading>
          <Text>How many held orders are waiting on each check.</Text>
          <Box xcss={xcss({ maxWidth: '760px' })}>
            <HorizontalBarChart data={d.reasons} xAccessor="n" yAccessor="label" height={Math.max(160, 56 * d.reasons.length)} />
          </Box>
        </Stack>
      ) : null}

      <Stack space="space.100">
        <Heading as="h3">Held orders</Heading>
        {held.length ? <DynamicTable head={head} rows={held.map(row)} rowsPerPage={10} /> : <Text>Nothing is held right now.</Text>}
      </Stack>

      {others.length ? (
        <Stack space="space.100">
          <Heading as="h3">Ready and paid</Heading>
          <DynamicTable head={head} rows={others.map(row)} rowsPerPage={10} />
        </Stack>
      ) : null}

      <Stack space="space.100">
        <Text>Search these in Jira too: <Strong>ctpVerdict = HELD</Strong>, <Strong>ctpAmount &gt; 1000</Strong>, or <Strong>ctpHoldEnds &lt; now()</Strong>. You only ever see orders on issues you can open.</Text>
        {!d.searchReady ? <SectionMessage appearance="information"><Text>Jira search is still indexing Clear to Pay. Give it a minute, then reload.</Text></SectionMessage> : null}
        <Inline space="space.100">
          <Button onClick={() => load()}>Refresh</Button>
          {d.isAdmin ? <Button appearance="subtle" onClick={async () => { const r = await call('rebuildIndex'); if (r) { setNote(`Rebuilt the search entry for ${r.synced} order${r.synced === 1 ? '' : 's'}. Give Jira a minute, then refresh.`); } }}>Rebuild search (admin)</Button> : null}
        </Inline>
      </Stack>
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><Dashboard /></React.StrictMode>);
