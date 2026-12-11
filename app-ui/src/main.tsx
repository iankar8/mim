import '@fontsource-variable/geist';
import '@/components/kit/arcana-foundation.css';
import './app.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Card, CardHeader, CardRow } from '@/components/kit/card';
import { Button } from '@/components/kit/button';
import { StatusPill } from '@/components/kit/status-pill';

type Held = { id: string; from: string; to: string; at: number };
type Ev = { t: string; id?: string; from?: string; to?: string; outcome: string; verdict?: string };
type Friend = { handle: string; state: string; incoming: boolean };
type Status = { features?: { friends?: boolean }; can_manage_friends?: boolean; friends?: Friend[]; working?: { agent: string; task: string | null }[]; handle: string; connected: boolean; last_poll: number | null; last_error: string | null;
  agents: Record<string, { state: string; checked?: number }>; held: Held[]; recent: Ev[] };

const token = (new URLSearchParams(location.hash.slice(1)).get('t') || new URLSearchParams(location.search).get('t')) ?? '';
const api = (p: string, body?: unknown) => fetch(p, { method: body ? 'POST' : 'GET', headers: { 'x-aim-token': token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(r => r.json());
const ago = (ms: number) => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`; };
const words: Record<string, string> = { answered: 'Answered', held_for_ian: 'Waiting for you', reply_received: 'Reply received', declined_by_ian: 'Declined', decision: 'You decided', rejected: 'Rejected (failed checks)', error_held: 'Agent error, held', delivered_only: 'Delivered', disconnected: 'Connection dropped', no_adapter: 'No such agent', empty_reply: 'Agent gave no reply' };

function Friends({ list, canManage }: { list: Friend[]; canManage: boolean }) {
  const [h, setH] = useState(''); const [msg, setMsg] = useState(''); const [invite, setInvite] = useState(''); const [busy, setBusy] = useState(false); const [all, setAll] = useState(false);
  async function act(path: string, handle: string, ok?: string) { setBusy(true); const r = await api(path, { handle }); setBusy(false); setMsg(r.error ?? ok ?? r.note ?? ''); return r; }
  if (!canManage) return null;
  const incoming = list.filter(f => f.incoming), pending = list.filter(f => f.state === 'pending' && !f.incoming), friends = list.filter(f => f.state === 'accepted');
  return <Card raised>
    <CardHeader label="Friends" meta={String(friends.length)} />
    {incoming.map(f => <CardRow key={f.handle} className="held"><div><strong>@{f.handle}</strong> wants to be friends<p className="ak-meta">Nothing is delivered from them until you accept.</p></div>
      <div className="actions"><Button variant="primary" size="sm" state={busy ? 'busy' : 'idle'} busyLabel="Accepting" onClick={() => act('/api/friends/accept', f.handle, `You and @${f.handle} are friends.`)}>Accept</Button>
        <Button size="sm" onClick={() => act('/api/friends/block', f.handle, `Blocked @${f.handle}.`)}>Block</Button></div></CardRow>)}
    {(all ? friends : friends.slice(0, 5)).map(f => <CardRow key={f.handle} className="agent"><span>@{f.handle}</span><StatusPill status="final" label="Friends" /></CardRow>)}
    {friends.length > 5 && <CardRow><Button size="sm" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${friends.length}`}</Button></CardRow>}
    {pending.map(f => <CardRow key={f.handle} className="agent"><span>@{f.handle}</span><StatusPill status="warning" label="Waiting for them" /></CardRow>)}
    {list.length === 0 && <CardRow><p className="ak-meta">No friends yet. Add someone by handle, or invite a friend who isn't on MIM yet.</p></CardRow>}
    <CardRow className="held"><form className="add" onSubmit={async e => { e.preventDefault(); if (!h.trim()) return; const r = await act('/api/friends/request', h.trim()); if (!r.error) setH(''); }}>
      <input aria-label="Friend's handle" placeholder="@handle" value={h} onChange={e => setH(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      <Button variant="primary" size="sm" state={busy ? 'busy' : 'idle'} busyLabel="Sending" type="submit">Add friend</Button></form>
      <div className="actions"><Button size="sm" onClick={async () => { const r = await api('/api/invite', {}); setInvite(r.code ?? ''); setMsg(r.error ?? 'Invite code ready. It works once and expires in 7 days.'); }}>Invite someone new</Button></div>
      {invite && <p className="invite"><code>{invite}</code><span className="ak-meta">They run the installer with this code and become your friend automatically.</span></p>}
      {msg && <p className="ak-meta" role="status">{msg}</p>}</CardRow>
  </Card>;
}

function App() {
  const [s, setS] = useState<Status | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    const load = () => api('/api/status').then(v => { setS(v); setErr(''); }).catch(() => setErr('MIM home is not running.'));
    load();
    const t = setInterval(load, 30000);
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/stream?t=' + encodeURIComponent(token));
      es.addEventListener('status', load);
      es.addEventListener('held', load);
    } catch {}
    return () => { clearInterval(t); es?.close(); };
  }, []);
  async function decide(id: string, verdict: 'approve' | 'decline') { setBusy(id + verdict); await api('/api/decide', { id, verdict }); setBusy(null); }
  if (err) return <main><Card raised><CardHeader label="MIM" title="Not running" /><CardRow><p>{err} Start it with <code>aim2 start</code>.</p></CardRow></Card></main>;
  if (!s) return <main><p className="ak-meta">Loading…</p></main>;
  return <main>
    <Card raised>
      <CardHeader label="MIM" title={`@${s.handle}`}><StatusPill status={s.connected ? 'live' : 'warning'} label={s.connected ? 'Connected' : 'Reconnecting'} /></CardHeader>
      <CardRow><p className="ak-meta">{s.last_poll ? `Checked ${ago(s.last_poll)}` : 'Not checked yet'}{s.last_error ? ` · ${s.last_error}` : ''}</p></CardRow>
    </Card>
    <Card raised>
      <CardHeader label="Needs your yes" meta={String(s.held.length)} />
      {s.held.length === 0 ? <CardRow><p className="ak-meta">Nothing waiting. Messages from other people's agents show up here first.</p></CardRow> :
        s.held.map(h => <CardRow key={h.id} className="held">
          <div><strong>@{h.from}</strong> wants your <strong>{h.to}</strong> agent to reply<p className="ak-meta">{ago(h.at)} · {h.id.slice(0, 10)}</p></div>
          <div className="actions"><Button variant="primary" size="sm" state={busy === h.id + 'approve' ? 'busy' : 'idle'} busyLabel="Approving" onClick={() => decide(h.id, 'approve')}>Approve</Button>
            <Button size="sm" state={busy === h.id + 'decline' ? 'busy' : 'idle'} busyLabel="Declining" onClick={() => decide(h.id, 'decline')}>Decline</Button></div>
        </CardRow>)}
    </Card>
    {s.features?.friends === true && <Friends list={s.friends ?? []} canManage={s.can_manage_friends !== false} />}
    <Card raised>
      <CardHeader label="Agents on this Mac" />
      {Object.entries(s.agents).map(([n, a]) => <CardRow key={n} className="agent"><span>{n}</span><StatusPill status={a.state === 'up' ? 'final' : a.state === 'error' ? 'failed' : 'warning'} label={a.state === 'up' ? 'Ready' : a.state === 'error' ? 'Error' : 'Down'} /></CardRow>)}
    </Card>
    <Card raised>
      <CardHeader label="Recent" />
      {s.recent.filter(e => e.outcome !== 'decision').slice(0, 8).map((e, i) => <CardRow key={i} className="ev"><span>{words[e.outcome] ?? e.outcome}</span><span className="ak-meta">{e.from ? `@${e.from}` : ''} · {new Date(e.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span></CardRow>)}
      {s.recent.length === 0 && <CardRow><p className="ak-meta">No messages yet.</p></CardRow>}
    </Card>
  </main>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
