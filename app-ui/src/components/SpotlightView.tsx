import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { Check, Clock, CornerDownLeft, GitMerge, RotateCcw, Scale, Sparkles, Terminal, X } from 'lucide-react';
import { api } from '../types';
import type { St, Suggestion } from '../types';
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
const COUNCIL_PREFIX_RE = /^\/council\s+/i;
const LATER_PREFIX_RE = /^(?:@([a-z0-9_]{2,20})\s+)?\/later\s+/i;
const BAR_HEIGHT = 68;
const ERR_HEIGHT = 26;
const LIST_HEAD_HEIGHT = 28;
const ROW_HEIGHT = 42;
const DECK_ROW_HEIGHT = 46;
const FOOT_HEIGHT = 36;
const MAX_HEIGHT = 356;

export function SpotlightView(): ReactElement {
  const [s, setS] = useState<St | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [targets, setTargets] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sendOnPick, setSendOnPick] = useState(false);
  const [selIdx, setSelIdx] = useState(0);
  const [deckSelIdx, setDeckSelIdx] = useState(0);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState('');
  const [confirm, setConfirm] = useState('');
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  const loadStatus = useCallback(() => {
    api<St>('/api/status')
      .then((v) => {
        if (v.http === 200) setS(v);
      })
      .catch(() => {});
  }, []);

  const loadSuggestions = useCallback(() => {
    api<{ suggestions?: Suggestion[] }>('/api/suggestions')
      .then((v) => {
        if (v.http === 200 && Array.isArray(v.suggestions)) {
          setSuggestions(v.suggestions.slice(0, 3));
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadStatus();
    loadSuggestions();
    inputRef.current?.focus();
    const onFocus = () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setErr('');
      setConfirm('');
      setPickerOpen(false);
      setSendOnPick(false);
      setDeckSelIdx(0);
      loadStatus();
      loadSuggestions();
      setTimeout(() => inputRef.current?.focus(), 16);
    };
    window.addEventListener('aim-spotlight-focus', onFocus);
    return () => window.removeEventListener('aim-spotlight-focus', onFocus);
  }, [loadStatus, loadSuggestions]);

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

  useEffect(() => {
    setDeckSelIdx((prev) => (suggestions.length === 0 ? 0 : Math.min(prev, suggestions.length - 1)));
  }, [suggestions.length]);

  const isCouncilMode = COUNCIL_PREFIX_RE.test(text);
  const laterMatch = !isCouncilMode ? LATER_PREFIX_RE.exec(text) : null;
  const isLaterMode = Boolean(laterMatch);

  const showMenu = drawerOpen && filteredOptions.length > 0;
  const showDeck = !showMenu && !confirm && text === '' && targets.length === 0 && suggestions.length > 0;

  // Smoothly resize the native Liquid Glass NSPanel (top-edge pinned, like Spotlight & Raycast).
  useEffect(() => {
    let h = BAR_HEIGHT;
    if (err || confirm) h += ERR_HEIGHT;
    if (showMenu) {
      const rows = Math.min(filteredOptions.length, 5);
      h += 1 + LIST_HEAD_HEIGHT + rows * ROW_HEIGHT + 12 + FOOT_HEIGHT;
    } else if (showDeck) {
      const rows = Math.min(suggestions.length, 3);
      h += 1 + LIST_HEAD_HEIGHT + rows * DECK_ROW_HEIGHT + 12 + FOOT_HEIGHT;
    }
    postNative({
      type: 'resize-spotlight',
      height: Math.min(MAX_HEIGHT, h),
      expanded: showMenu || showDeck,
    });
  }, [showMenu, showDeck, filteredOptions.length, suggestions.length, err, confirm]);

  const executeSuggestion = async (sug: Suggestion) => {
    if (runningId || sending) return;
    setRunningId(sug.id);
    setErr('');
    try {
      const r = await api<{ open_main?: boolean }>('/api/suggestions/exec', { id: sug.id });
      if (r.http >= 400 || r.error) {
        setErr(r.error || 'Could not run suggestion.');
        setRunningId(null);
        return;
      }
      playSound('tap');
      setSuggestions((prev) => prev.filter((x) => x.id !== sug.id));
      setRunningId(null);
      if (r.open_main) {
        postNative({ type: 'open-main' });
      } else {
        closePanel();
      }
    } catch {
      setErr('MIM daemon is unreachable.');
      setRunningId(null);
    }
  };

  const dismissSuggestion = (sug: Suggestion, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSuggestions((prev) => prev.filter((x) => x.id !== sug.id));
    void api('/api/suggestions/dismiss', { id: sug.id }).catch(() => {});
    inputRef.current?.focus();
  };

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

  const pickBestLocalAgent = (): string => {
    const local = Object.keys(s?.agents ?? {});
    const pref = ['codex', 'claude', 'agy', 'opencode', ...local];
    const healthy = pref.find((a) => local.includes(a) && s?.agents?.[a]?.state !== 'down');
    return healthy ?? local[0] ?? 'codex';
  };

  const finishWithConfirm = (message: string) => {
    playSound('tap');
    setText('');
    setTargets([]);
    setPickerOpen(false);
    setSendOnPick(false);
    setSending(false);
    setConfirm(message);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setConfirm('');
      closePanel();
    }, 850);
  };

  const dispatchCouncil = async (question: string) => {
    if (sending) return;
    setSending(true);
    setErr('');
    setConfirm('');
    try {
      const r = await api<{ agents?: string[]; batch_id?: string }>('/api/council', {
        text: question,
      });
      if (r.http >= 400 || r.error) {
        setErr(r.error || 'Could not start /council.');
        setSending(false);
        return;
      }
      const names = (r.agents ?? []).map((a) => ag(a).label).join(' + ');
      finishWithConfirm(names ? `Council sent to ${names}` : 'Council sent');
    } catch {
      setErr('MIM daemon is unreachable.');
      setSending(false);
    }
  };

  const dispatchLater = async (toAgent: string, taskText: string) => {
    if (sending) return;
    setSending(true);
    setErr('');
    setConfirm('');
    try {
      const r = await api('/api/task/create', {
        from: 'me',
        to_agent: toAgent,
        title: taskText.slice(0, 200),
        text: taskText,
        defer: 'idle',
      });
      if (r.http >= 400 || r.error) {
        setErr(r.error || 'Could not queue idle task.');
        setSending(false);
        return;
      }
      finishWithConfirm(`Queued for idle · ${ag(toAgent).label}`);
    } catch {
      setErr('MIM daemon is unreachable.');
      setSending(false);
    }
  };

  const submit = async () => {
    if (sending) return;
    const raw = text.trim();
    if (!raw) return;

    if (COUNCIL_PREFIX_RE.test(text)) {
      const question = text.replace(COUNCIL_PREFIX_RE, '').trim();
      if (!question) {
        setErr('Type a question after /council.');
        return;
      }
      await dispatchCouncil(question);
      return;
    }

    const lm = LATER_PREFIX_RE.exec(text);
    if (lm) {
      const taskText = text.replace(LATER_PREFIX_RE, '').trim();
      if (!taskText) {
        setErr('Type a task after /later.');
        return;
      }
      const explicitTarget =
        targets.find((t) => t !== 'here') ??
        (lm[1] ? lm[1].toLowerCase() : undefined);
      const toAgent = explicitTarget || pickBestLocalAgent();
      await dispatchLater(toAgent, taskText);
      return;
    }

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
    if (showDeck && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && ['1', '2', '3'].includes(e.key)) {
      const idx = Number(e.key) - 1;
      const picked = suggestions[idx];
      if (picked) {
        e.preventDefault();
        void executeSuggestion(picked);
        return;
      }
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
    } else if (showDeck) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setDeckSelIdx((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setDeckSelIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const picked = suggestions[deckSelIdx] ?? suggestions[0];
        if (picked) void executeSuggestion(picked);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        setSendOnPick(false);
        setPickerOpen(true);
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

  const readyToSend = Boolean(text.trim()) && !sending;

  const renderDeckIcon = (sug: Suggestion) => {
    if (sug.kind === 'sync_pair') {
      return (
        <span className="spot-deck-orb warn" aria-hidden>
          <GitMerge size={13} />
        </span>
      );
    }
    if (sug.kind === 'open_session') {
      return (
        <span className="spot-deck-orb" aria-hidden>
          <Terminal size={13} />
        </span>
      );
    }
    if (sug.kind === 'retry' || sug.kind === 'rotate_codex') {
      return (
        <span className="spot-deck-orb" aria-hidden>
          <RotateCcw size={13} />
        </span>
      );
    }
    if (sug.agent && ['codex', 'claude', 'opencode', 'agy', 'grok', 'muse', 'duet', 'instinct'].includes(sug.agent)) {
      return <Mark name={sug.agent} size={22} />;
    }
    return (
      <span className="spot-deck-orb" aria-hidden>
        <Sparkles size={13} />
      </span>
    );
  };

  return (
    <div className={'spot' + (showMenu || showDeck ? ' expanded' : '')} role="dialog" aria-label="MIM Quick Message">
      <div className="spot-bar">
        <span className="spot-brand" aria-hidden>
          <AimLogo live={Boolean(s?.connected)} />
        </span>

        <div className="spot-pills">
          {isCouncilMode && (
            <span className="spot-pill council" aria-label="Council mode">
              <Scale size={12} aria-hidden />
              <span>Council · 2 models</span>
            </span>
          )}
          {isLaterMode && (
            <span className="spot-pill later" aria-label="Idle queue mode">
              <Clock size={12} aria-hidden />
              <span>/later · idle queue</span>
            </span>
          )}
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
                : 'Message an agent…  (@claude, /council, /later)'
            }
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (err) setErr('');
              if (confirm) setConfirm('');
              if (sendOnPick) setSendOnPick(false);
            }}
            onKeyDown={onKeyDown}
          />
        </div>

        <div className="spot-trail">
          {readyToSend && (isCouncilMode || isLaterMode || effectiveTargets.length > 0) ? (
            <button
              type="button"
              className="spot-send"
              disabled={sending}
              onClick={() => void submit()}
              title={isCouncilMode ? 'Run Council (Return)' : isLaterMode ? 'Queue for idle (Return)' : 'Send (Return)'}
            >
              <CornerDownLeft size={13} aria-hidden />
              <span>
                {sending
                  ? 'Sending'
                  : isCouncilMode
                    ? 'Council'
                    : isLaterMode
                      ? 'Queue'
                      : 'Send'}
              </span>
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
      {confirm && !err && (
        <p className="spot-confirm" role="status">
          <Check size={12} aria-hidden />
          <span>{confirm}</span>
        </p>
      )}

      {showDeck && (
        <>
          <div className="spot-div" />
          <div className="spot-sec">
            <span>Suggested next</span>
            <span>{suggestions.length} ready</span>
          </div>
          <ul className="spot-menu spot-deck" role="listbox" aria-label="Suggested actions">
            {suggestions.map((sug, idx) => {
              const active = idx === deckSelIdx;
              const busy = runningId === sug.id;
              return (
                <li key={sug.id} role="option" aria-selected={active} className="spot-deck-item">
                  <button
                    type="button"
                    className={'spot-deck-row' + (active ? ' on' : '')}
                    disabled={Boolean(runningId)}
                    onMouseEnter={() => setDeckSelIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      void executeSuggestion(sug);
                    }}
                  >
                    <span className="spot-deck-l">
                      {renderDeckIcon(sug)}
                      <span className="spot-deck-copy">
                        <strong className="spot-deck-title">
                          {sug.title}
                          {sug.badge && <span className="spot-deck-badge">{sug.badge}</span>}
                        </strong>
                        {sug.subtitle && <span className="spot-deck-sub">{busy ? 'Running…' : sug.subtitle}</span>}
                      </span>
                    </span>
                    <span className="spot-deck-r">
                      <kbd className="spot-row-kbd">⌘{idx + 1}</kbd>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="spot-deck-x"
                    aria-label={`Dismiss ${sug.title}`}
                    title="Dismiss for 4 hours"
                    onMouseDown={(e) => dismissSuggestion(sug, e)}
                  >
                    <X size={11} />
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="spot-foot">
            <span className="spot-foot-l">
              <i className="spot-live-dot" aria-hidden />
              Type to message any agent, or run a suggestion
            </span>
            <span className="spot-foot-r">
              <span><kbd>⌘1–{suggestions.length}</kbd> run</span>
              <span><kbd>↑↓</kbd> move</span>
              <span><kbd>Tab</kbd> agents</span>
              <span><kbd>esc</kbd></span>
            </span>
          </div>
        </>
      )}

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
