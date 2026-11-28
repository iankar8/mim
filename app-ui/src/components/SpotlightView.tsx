import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import { Check, CornerDownLeft, X } from 'lucide-react';
import { api } from '../types';
import type { St } from '../types';
import { ag, knownAgents } from '../agents';
import { closePanel, playSound, postNative } from '../sounds';
import { AimLogo, Mark } from './Mark';

interface MentionOption {
  id: string;
  label: string;
  sub: string;
  down: boolean;
  isHere?: boolean;
}

const MENTION_RE = /(?:^|\s)@([a-z0-9_]*)$/i;
const INLINE_MENTION_RE = /(?:^|\s)@([a-z0-9_]{2,20})\b/gi;
const BAR_HEIGHT = 68;
const ERR_HEIGHT = 26;
const LIST_HEAD_HEIGHT = 28;
const ROW_HEIGHT = 42;
const FOOT_HEIGHT = 36;
const MAX_HEIGHT = 356;

export function SpotlightView(): ReactElement {
  const [s, setS] = useState<St | null>(null);
  const [targets, setTargets] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sendOnPick, setSendOnPick] = useState(false);
  const [selIdx, setSelIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const loadStatus = useCallback(() => {
    api<St>('/api/status')
      .then((v) => {
        if (v.http === 200) setS(v);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadStatus();
    inputRef.current?.focus();
    const onFocus = () => {
      setErr('');
      setPickerOpen(false);
      setSendOnPick(false);
      loadStatus();
      setTimeout(() => inputRef.current?.focus(), 16);
    };
    window.addEventListener('aim-spotlight-focus', onFocus);
    return () => window.removeEventListener('aim-spotlight-focus', onFocus);
  }, [loadStatus]);

  const agents = useMemo(() => (s ? knownAgents(s) : []), [s]);
  const healthyCount = useMemo(
    () => agents.filter((a) => s?.agents?.[a]?.state !== 'down').length,
    [agents, s],
  );

  const options = useMemo<MentionOption[]>(() => {
    const out: MentionOption[] = [];
    for (const a of agents) {
      const st = s?.agents?.[a]?.state;
      const isCloud = Boolean(s?.cloud?.[a]);
      const isRemote = !s?.agents?.[a] && !isCloud;
      out.push({
        id: a,
        label: ag(a).label,
        sub: st === 'down' ? 'Cooling down' : isCloud ? '24/7 Cloud' : isRemote ? 'Remote' : 'This Mac',
        down: st === 'down',
      });
    }
    out.push({
      id: 'here',
      label: 'All healthy agents',
      sub: healthyCount ? `Broadcast · ${healthyCount} online` : 'Broadcast to all',
      down: false,
      isHere: true,
    });
    return out;
  }, [agents, healthyCount, s]);

  const mentionMatch = MENTION_RE.exec(text);
  const mentionQuery = mentionMatch ? mentionMatch[1].toLowerCase() : null;
  const drawerOpen = mentionQuery !== null || pickerOpen;

  const filteredOptions = useMemo(() => {
    if (!drawerOpen) return [];
    const q = mentionQuery ?? '';
    if (!q) return options;
    return options.filter(
      (o) =>
        o.id.toLowerCase().includes(q) ||
        o.label.toLowerCase().includes(q),
    );
  }, [drawerOpen, mentionQuery, options]);

  useEffect(() => {
    setSelIdx(0);
  }, [mentionQuery, pickerOpen]);

  // Smoothly resize the native Liquid Glass NSPanel (top-edge pinned, like Spotlight & Raycast).
  useEffect(() => {
    const hasMenu = drawerOpen && filteredOptions.length > 0;
    let h = BAR_HEIGHT;
    if (err) h += ERR_HEIGHT;
    if (hasMenu) {
      const rows = Math.min(filteredOptions.length, 5);
      h += 1 + LIST_HEAD_HEIGHT + rows * ROW_HEIGHT + 12 + FOOT_HEIGHT;
    }
    postNative({
      type: 'resize-spotlight',
      height: Math.min(MAX_HEIGHT, h),
      expanded: hasMenu,
    });
  }, [drawerOpen, filteredOptions.length, err]);

  const addTarget = (id: string) => {
    setTargets((prev) => {
      if (id === 'here') return ['here'];
      const clean = prev.filter((x) => x !== 'here');
      return clean.includes(id) ? clean : [...clean, id];
    });
  };

  const toggleTarget = (id: string) => {
    setTargets((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (id === 'here') return ['here'];
      return [...prev.filter((x) => x !== 'here'), id];
    });
  };

  const extractInlineTargets = (raw: string): string[] => {
    const inlineFound: string[] = [];
    const knownSet = new Set(['here', 'all', ...agents]);
    let match: RegExpExecArray | null;
    INLINE_MENTION_RE.lastIndex = 0;
    while ((match = INLINE_MENTION_RE.exec(raw)) !== null) {
      const m = match[1].toLowerCase();
      if (knownSet.has(m)) inlineFound.push(m === 'all' ? 'here' : m);
    }
    return [...new Set(inlineFound)];
  };

  const dispatchSend = async (finalTargets: string[], raw: string, stripLeadingMentions: boolean) => {
    if (sending) return;
    const cleaned = stripLeadingMentions
      ? raw.replace(/^(?:@[a-z0-9_]{2,20}[,:]?\s+)+/i, '').trim() || raw
      : raw;

    setSending(true);
    setErr('');
    try {
      const r = await api('/api/send', {
        from: 'me',
        targets: finalTargets.map((t) => '@' + t),
        text: cleaned,
      });
      if (r.http >= 400 || r.error) {
        setErr(r.error || 'Could not send message.');
        setSending(false);
        return;
      }
      playSound('tap');
      setText('');
      setTargets([]);
      setPickerOpen(false);
      setSendOnPick(false);
      setSending(false);
      closePanel();
    } catch {
      setErr('MIM daemon is unreachable.');
      setSending(false);
    }
  };

  const submit = async () => {
    if (sending) return;
    const raw = text.trim();
    if (!raw) return;

    const inlineFound = extractInlineTargets(raw);
    if (targets.length === 0 && inlineFound.length === 0) {
      // No recipient chosen yet — pop open the Raycast picker to choose who gets it (no accidental @here blasts).
      setSendOnPick(true);
      setPickerOpen(true);
      return;
    }

    const finalTargets = targets.length ? targets : inlineFound;
    await dispatchSend(finalTargets, raw, targets.length === 0 && inlineFound.length > 0);
  };

  const applyOption = (opt: MentionOption, keepOpen = false) => {
    if (sendOnPick && !keepOpen && text.trim()) {
      const nextTargets =
        opt.id === 'here'
          ? ['here']
          : [...new Set([...targets.filter((x) => x !== 'here'), opt.id])];
      void dispatchSend(nextTargets, text.trim(), false);
      return;
    }
    if (mentionQuery !== null) {
      addTarget(opt.id);
      setText((prev) => prev.replace(MENTION_RE, (m) => (m.startsWith(' ') ? ' ' : '')).replace(/^\s+/, ''));
    } else if (keepOpen) {
      toggleTarget(opt.id);
    } else {
      addTarget(opt.id);
    }
    if (!keepOpen) {
      setPickerOpen(false);
      setSendOnPick(false);
    }
    setErr('');
    inputRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      postNative({ type: 'open-main' });
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (pickerOpen && mentionQuery === null) {
        setPickerOpen(false);
        setSendOnPick(false);
      } else {
        closePanel();
      }
      return;
    }
    if (drawerOpen && filteredOptions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelIdx((i) => (i + 1) % filteredOptions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelIdx((i) => (i - 1 + filteredOptions.length) % filteredOptions.length);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        applyOption(filteredOptions[selIdx] ?? filteredOptions[0], mentionQuery === null);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        applyOption(filteredOptions[selIdx] ?? filteredOptions[0], false);
        return;
      }
    } else {
      if (e.key === 'Tab' || (e.key === 'ArrowDown' && !text.trim())) {
        e.preventDefault();
        setSendOnPick(false);
        setPickerOpen(true);
        return;
      }
    }
    if (e.key === 'Backspace' && text === '' && targets.length > 0) {
      setTargets((prev) => prev.slice(0, -1));
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const inlinePreview = useMemo(() => extractInlineTargets(text), [text, agents]);
  const effectiveTargets = targets.length ? targets : inlinePreview;
  const footerSummary = sendOnPick
    ? 'Choose an agent and press ↩ to send'
    : effectiveTargets.length === 0
      ? 'Pick an agent (Tab or @agent)'
      : effectiveTargets.length === 1 && effectiveTargets[0] === 'here'
        ? `Broadcast to ${healthyCount || agents.length || 'all'} healthy agents`
        : `Encrypted to ${effectiveTargets.map((t) => '@' + t).join(', ')}`;

  const showMenu = drawerOpen && filteredOptions.length > 0;
  const readyToSend = Boolean(text.trim()) && !sending;

  return (
    <div className={'spot' + (showMenu ? ' expanded' : '')} role="dialog" aria-label="MIM Quick Message">
      <div className="spot-bar">
        <span className="spot-brand" aria-hidden>
          <AimLogo live={Boolean(s?.connected)} />
        </span>

        <div className="spot-pills">
          {targets.map((t) => (
            <span key={t} className={'spot-pill' + (t === 'here' ? ' here' : '')}>
              {t !== 'here' && <Mark name={t} size={15} />}
              <span>@{t}</span>
              <button
                type="button"
                aria-label={`Remove @${t}`}
                onClick={() => {
                  setTargets((prev) => prev.filter((x) => x !== t));
                  inputRef.current?.focus();
                }}
              >
                <X size={10} />
              </button>
            </span>
          ))}

          <input
            ref={inputRef}
            className="spot-input"
            type="text"
            autoFocus
            spellCheck={false}
            placeholder={
              targets.length
                ? `Message ${targets.map((t) => '@' + t).join(', ')}…`
                : 'Message an agent…  (@claude, @here)'
            }
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (err) setErr('');
              if (sendOnPick) setSendOnPick(false);
            }}
            onKeyDown={onKeyDown}
          />
        </div>

        <div className="spot-trail">
          {readyToSend && effectiveTargets.length > 0 ? (
            <button
              type="button"
              className="spot-send"
              disabled={sending}
              onClick={() => void submit()}
              title="Send (Return)"
            >
              <CornerDownLeft size={13} aria-hidden />
              <span>{sending ? 'Sending' : 'Send'}</span>
            </button>
          ) : readyToSend ? (
            <button
              type="button"
              className="spot-send"
              disabled={sending}
              onClick={() => void submit()}
              title="Choose recipient (Return)"
            >
              <CornerDownLeft size={13} aria-hidden />
              <span>Send to…</span>
            </button>
          ) : (
            <button
              type="button"
              className={'spot-kbd-btn' + (pickerOpen ? ' on' : '')}
              onClick={() => {
                setSendOnPick(false);
                setPickerOpen((v) => !v);
                inputRef.current?.focus();
              }}
              title="Pick agent (Tab)"
            >
              <kbd>Tab</kbd>
              <span>Agents</span>
            </button>
          )}
        </div>
      </div>

      {err && <p className="spot-err" role="alert">{err}</p>}

      {showMenu && (
        <>
          <div className="spot-div" />
          <div className="spot-sec">
            <span>
              {sendOnPick
                ? 'Send to…'
                : mentionQuery
                  ? `Matching "@${mentionQuery}"`
                  : 'Recipients'}
            </span>
            <span>{healthyCount} online</span>
          </div>
          <ul className="spot-menu" role="listbox" aria-label="Choose agent">
            {filteredOptions.map((opt, idx) => {
              const picked = targets.includes(opt.id);
              return (
                <li key={opt.id} role="option" aria-selected={idx === selIdx}>
                  <button
                    type="button"
                    className={'spot-opt' + (idx === selIdx ? ' on' : '') + (opt.down ? ' down' : '')}
                    onMouseEnter={() => setSelIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyOption(opt, false);
                    }}
                  >
                    <span className="spot-opt-l">
                      {opt.isHere ? (
                        <span className="spot-here-orb" aria-hidden>@</span>
                      ) : (
                        <Mark name={opt.id} size={22} />
                      )}
                      <span className="spot-opt-names">
                        <strong>{opt.label}</strong>
                        <span className="spot-opt-handle">@{opt.id}</span>
                      </span>
                    </span>
                    <span className="spot-opt-r">
                      <span className={'spot-opt-sub' + (opt.down ? ' down' : '')}>
                        {!opt.down && <i className="spot-live-dot" aria-hidden />}
                        {opt.sub}
                      </span>
                      {picked && (
                        <span className="spot-picked" aria-label="Selected">
                          <Check size={12} />
                        </span>
                      )}
                      {idx === selIdx && (
                        <kbd className="spot-row-kbd">{sendOnPick ? '↩ send' : '↩'}</kbd>
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="spot-foot">
            <span className="spot-foot-l">
              <i className="spot-live-dot" aria-hidden />
              {footerSummary}
            </span>
            <span className="spot-foot-r">
              <span><kbd>↑↓</kbd> move</span>
              <span><kbd>Tab</kbd> toggle</span>
              <span><kbd>⌘O</kbd> chat</span>
              <span><kbd>esc</kbd></span>
            </span>
          </div>
        </>
      )}
    </div>
  );
}
