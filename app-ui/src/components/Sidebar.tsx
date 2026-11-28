import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Settings } from 'lucide-react';
import { DigitRoller } from '@/components/kit/digit-roller';
import { navItems } from '../types';
import type { St, Tab } from '../types';
import { ag, liveAgents } from '../agents';
import { AimLogo, Mark } from './Mark';

export interface SidebarProps {
  handle: string;
  connected: boolean;
  tab: Tab;
  instantNav: boolean;
  onSelectTab: (tab: Tab, viaKeyboard?: boolean) => void;
  counts: Record<Exclude<Tab, 'settings'>, number>;
  heldCount: number;
  status: St;
  thinkingAgents: Set<string>;
  activeThread: string;
  onJumpToAgent: (agent: string) => void;
  onOpenReport: () => void;
}

export function Sidebar({
  handle,
  connected,
  tab,
  instantNav,
  onSelectTab,
  counts,
  heldCount,
  status,
  thinkingAgents,
  activeThread,
  onJumpToAgent,
  onOpenReport,
}: SidebarProps): ReactElement {
  const [popOpen, setPopOpen] = useState(false);
  const popWrapRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setPopOpen(false);
  }, [tab]);

  useEffect(() => {
    if (!popOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (popWrapRef.current && !popWrapRef.current.contains(e.target as Node)) {
        setPopOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPopOpen(false);
        pillRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [popOpen]);

  const openAsks = (status.asks ?? []).filter((a) => a.state === 'open');
  const items = navItems(status, counts.approvals, tab);
  const idx = items.findIndex((n) => n.id === tab);

  const all = liveAgents(status);
  const upCount = all.filter(([, st]) => st === 'up').length;
  const downCount = all.filter(([, st]) => st === 'down').length;
  const thinkingList = [...thinkingAgents].filter((a) => a && a !== 'me');
  const pillLabel = !connected
    ? 'Reconnecting'
    : thinkingList.length === 1
      ? `${ag(thinkingList[0]).label} thinking`
      : thinkingList.length > 1
        ? `${thinkingList.length} thinking`
        : downCount > 0
          ? `${downCount} offline`
          : upCount > 0
            ? `${upCount} live`
            : 'Standby';
  const dotCls = !connected
    ? 'off'
    : thinkingList.length > 0
      ? 'think'
      : downCount > 0
        ? 'off'
        : upCount > 0
          ? ''
          : 'idle';

  return (
    <aside className="side">
      <div className="brand">
        <AimLogo live={openAsks.length > 0} />
        <b>@{handle}</b>
      </div>
      <nav aria-label="Sections">
        {idx >= 0 && (
          <span
            className={'ind' + (instantNav ? ' instant' : '')}
            style={{ transform: `translateY(${idx * 40}px)` }}
          />
        )}
        {items.map((item) => {
          const c = counts[item.id];
          const hot = (item.id === 'room' || item.id === 'approvals') && heldCount > 0;
          return (
            <button
              key={item.id}
              type="button"
              className={tab === item.id ? 'on' : ''}
              title={`${item.label} (${item.shortcut})`}
              onClick={() => onSelectTab(item.id, false)}
              aria-current={tab === item.id ? 'page' : undefined}
            >
              <span>{item.label}</span>
              <span className="nav-r">
                {c > 0 ? (
                  <em className={hot ? 'hot' : ''}>
                    <DigitRoller value={c} silent />
                  </em>
                ) : (
                  <kbd aria-hidden>{item.shortcut}</kbd>
                )}
              </span>
            </button>
          );
        })}
      </nav>
      <div className="foot">
        <div className="presence-wrap" ref={popWrapRef}>
          <button
            ref={pillRef}
            type="button"
            className={'side-status' + (popOpen ? ' open' : '')}
            aria-haspopup="dialog"
            aria-expanded={popOpen}
            title="Agent status"
            onClick={() => setPopOpen((v) => !v)}
          >
            <i className={'side-dot ' + dotCls} aria-hidden />
            <span>{pillLabel}</span>
          </button>
          {popOpen && (
            <div className="presence-pop" role="dialog" aria-label="Agent status">
              <div className="presence-head">
                <span>Agents</span>
                <small>{!connected ? 'Reconnecting' : `${upCount} of ${all.length} live`}</small>
              </div>
              <div className="presence-list">
                {all.length === 0 ? (
                  <p className="presence-empty">No agents connected yet.</p>
                ) : (
                  all.map(([name, st]) => {
                    const isThinking = thinkingAgents.has(name);
                    const isSelected = tab === 'room' && activeThread === name;
                    const stText = isThinking
                      ? 'Thinking…'
                      : st === 'up'
                        ? 'Live'
                        : st === 'down'
                          ? 'Offline'
                          : 'Standby';
                    const stCls = isThinking
                      ? 'think'
                      : st === 'up'
                        ? ''
                        : st === 'down'
                          ? 'off'
                          : 'idle';
                    return (
                      <button
                        key={name}
                        type="button"
                        className={'presence-item' + (isSelected ? ' on' : '')}
                        onClick={() => {
                          onJumpToAgent(name);
                          setPopOpen(false);
                        }}
                      >
                        <span className={'la' + (isThinking ? ' thinking' : '')}>
                          <Mark name={name} size={22} />
                        </span>
                        <span className="presence-meta">
                          <strong>{ag(name).label}</strong>
                          <small>{stText}</small>
                        </span>
                        <i className={'side-dot ' + stCls} aria-hidden />
                      </button>
                    );
                  })
                )}
              </div>
              <button
                type="button"
                className="presence-manage"
                onClick={() => {
                  setPopOpen(false);
                  onSelectTab('settings', false);
                }}
              >
                Manage agents
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          className={'gear' + (tab === 'settings' ? ' on' : '')}
          aria-label="Settings"
          aria-current={tab === 'settings' ? 'page' : undefined}
          onClick={() => onSelectTab('settings', false)}
          title={connected ? 'Settings (⌘,) · connected' : 'Settings (⌘,) · reconnecting'}
        >
          <Settings size={17} strokeWidth={1.75} aria-hidden />
          {!connected && <i className="offline" />}
        </button>
      </div>
      <button type="button" className="help-btn" onClick={onOpenReport}>
        Something broken? Tell <b>@ian</b>
      </button>
    </aside>
  );
}
