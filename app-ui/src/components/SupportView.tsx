import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Send } from 'lucide-react';
import { Button } from '@/components/kit/button';
import { ago, api, apiFailed, supportLabel, token } from '../types';
import type { St } from '../types';
import { createRefresher } from '../refresh';
import { SelectMenu } from './SelectMenu';

// "Message Ian": the one built-in contact. Text only, one thread. Replies arrive as plain text and never reach an agent.
type SupportMsg = { id: string; from: string; to: string; text: string; at: number; status?: string; status_note?: string };
type SupportState = { handle: string; is_support: boolean; messages: SupportMsg[]; context_preview: unknown };

export function SupportView({ s, setMsg }: { s: St; setMsg: (m: string) => void }): ReactElement {
  const [data, setData] = useState<SupportState | null>(null);
  const [text, setText] = useState('');
  const [withContext, setWithContext] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const [support] = useState(() => createRefresher<SupportState>({
    load: async (signal) => {
      const r = await api<SupportState>('/api/support', undefined, { signal });
      return r.http === 200 && !r.error && Array.isArray(r.messages) ? r : undefined;
    },
    apply: setData,
  }));
  useEffect(() => {
    support.open();
    void support.run();
    const t = setInterval(support.poll, 30000);
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/stream?t=' + encodeURIComponent(token));
      es.addEventListener('chat', support.invalidate);
      let disconnected = false;
      es.addEventListener('error', () => { disconnected = true; });
      es.addEventListener('open', () => {
        if (disconnected) support.invalidate();
        disconnected = false;
      });
    } catch {}
    return () => {
      clearInterval(t);
      es?.close();
      support.close();
    };
  }, [support]);
  useEffect(() => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; }, [data?.messages?.length]);

  const me = '@' + s.handle + '/me';
  const isSupport = !!data?.is_support;
  const people = isSupport ? [...new Set((data?.messages ?? []).map((m) => (m.from === me ? m.to : m.from).replace(/^@/, '').split('/')[0]))] : [];
  const replyTo = to || people[people.length - 1] || '';

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const r = await api('/api/support/send', { text, include_context: withContext, ...(isSupport ? { to: replyTo } : {}) });
      if (apiFailed(r)) { setMsg(String(r.error ?? 'Could not send message.')); return; }
      setText(''); setWithContext(false); setMsg(isSupport ? `Sent to @${replyTo}.` : 'Sent. Ian usually replies within a day.');
      void support.run();
    } finally {
      setBusy(false);
    }
  }

  const msgs = data?.messages ?? [];
  return (
    <div className="support">
      <p className="support-lead">
        {isSupport
          ? 'Messages from testers arrive here as plain text. Nothing here reaches your agents.'
          : `Questions, bugs or ideas go straight to ${supportLabel(s).replace('Message ', '')}. Your agents can write here too, after you approve each message.`}
      </p>
      <div className="support-thread" ref={box} aria-live="polite">
        {msgs.length === 0 && <p className="empty">{isSupport ? 'No messages yet.' : 'No messages yet. Say hi, or tell Ian what broke.'}</p>}
        {msgs.map((m) => {
          const mine = m.from === me;
          return (
            <div key={m.id} className="ex">
              <div className={'msg ' + (mine ? 'out' : 'in')}>
                <div className="msg-col">
                  <span className="who">{mine ? 'You' : m.from.replace(/\/me$/, '')} <i>· {ago(m.at)}</i></span>
                  <p className="bub">{m.text}</p>
                  {m.status === 'failed' && <span className="rcpt failed">Not sent · {m.status_note}</span>}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <form className="support-compose" onSubmit={submit}>
        {isSupport && people.length > 0 && (
          <div className="support-to">
            <span>Reply to</span>
            <SelectMenu
              ariaLabel="Reply to"
              value={replyTo}
              options={people.map((p) => ({ value: p, label: `@${p}` }))}
              onChange={setTo}
              align="left"
              side="auto"
            />
          </div>
        )}
        <textarea
          aria-label={isSupport ? 'Reply' : 'Message to Ian'}
          placeholder={isSupport ? 'Write a reply…' : 'What happened, or what do you need?'}
          value={text}
          maxLength={4000}
          rows={3}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(e as unknown as FormEvent); }}
        />
        <div className="support-row">
          {!isSupport && (
            <label className="support-ctx">
              <input type="checkbox" checked={withContext} onChange={(e) => setWithContext(e.target.checked)} />
              Include app version and recent errors
              <button type="button" className="inline-link" onClick={() => setShowContext((v) => !v)}>{showContext ? 'Hide' : 'What is sent?'}</button>
            </label>
          )}
          <Button
            variant="primary"
            size="sm"
            type="submit"
            icon={<Send size={13} aria-hidden />}
            state={busy ? 'busy' : 'idle'}
            busyLabel="Sending"
            disabled={!text.trim() || (isSupport && !replyTo)}
          >
            Send
          </Button>
        </div>
        {showContext && !isSupport && <pre className="support-preview">{JSON.stringify(data?.context_preview ?? {}, null, 2)}</pre>}
      </form>
    </div>
  );
}
