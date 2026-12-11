import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Check, Search, SlidersHorizontal, X } from 'lucide-react';
import { DigitRoller } from '@/components/kit/digit-roller';
import { navItems, TEST_AGENT_RE } from '../types';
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
  onSelectFilter: (agent: string) => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  onOpenReport: () => void;
}

export function Sidebar({
  handle,
  connected,
  tab,
  onSelectTab,
  counts,
  heldCount,
  status,
  thinkingAgents,
  activeThread,
  onSelectFilter,
  searchOpen,
  onToggleSearch,
}: SidebarProps): ReactElement {
  const [popOpen, setPopOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const popWrapRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  const filterBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setPopOpen(false);
    setFilterOpen(false);
  }, [tab]);

  useEffect(() => {
    if (!popOpen && !filterOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (popOpen && popWrapRef.current && !popWrapRef.current.contains(e.target as Node)) {
        setPopOpen(false);
      }
      if (filterOpen && filterWrapRef.current && !filterWrapRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (filterOpen) {
          setFilterOpen(false);
          filterBtnRef.current?.focus();
        } else if (popOpen) {
          setPopOpen(false);
          pillRef.current?.focus();
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [popOpen, filterOpen]);

  const openAsks = (status.asks ?? []).filter((a) => a.state === 'open');
  const items = navItems(status, counts.approvals, tab);

  const all = liveAgents(status);
  const ownAgents = [
    ...new Set([
      ...Object.keys(status.agents ?? {}),
      ...(status.homes ?? []).flatMap((h) => h.agents ?? []),
    ]),
  ].filter((a) => a && a !== 'probe' && a !== 'me' && !TEST_AGENT_RE.test(a));

  const upCount = all.filter(([, st]) => st === 'up').length;
  const downCount = all.filter(([, st]) => st === 'down').length;
  const thinkingList = [...thinkingAgents].filter((a) => a && a !== 'me');
  const pillLabel = !connected
    ? 'Offline'
    : thinkingList.length === 1
      ? `${ag(thinkingList[0]).label} thinking`
      : thinkingList.length > 1
        ? `${thinkingList.length} thinking`
        : downCount > 0
          ? `${downCount} down`
          : upCount > 0
            ? `${upCount} up`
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
  const isFiltered = activeThread !== 'all';

  return (
    <header className="topbar">
      <div className="topbar-l">
        <div className="brand">
          <AimLogo live={openAsks.length > 0} />
          <b>@{handle}</b>
        </div>
        <div className="presence-wrap" ref={popWrapRef}>
          <button
            ref={pillRef}
            type="button"
            className={'side-status' + (dotCls === '' ? ' live' : '') + (popOpen ? ' open' : '')}
            aria-haspopup="dialog"
            aria-expanded={popOpen}
            title="Agent status & quick filter"
            onClick={() => {
              setFilterOpen(false);
              setPopOpen((v) => !v);
            }}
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
                          onSelectFilter(isSelected ? 'all' : name);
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
      </div>

      <nav className="top-seg" aria-label="Sections">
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
              {c > 0 && (
                <em className={hot ? 'hot' : ''}>
                  <DigitRoller value={c} silent />
                </em>
              )}
            </button>
          );
        })}
        <button
          type="button"
          className={tab === 'settings' ? 'on' : ''}
          title={connected ? 'Settings (⌘,)' : 'Settings (⌘,) · reconnecting'}
          onClick={() => onSelectTab('settings', false)}
          aria-current={tab === 'settings' ? 'page' : undefined}
        >
          <span>Settings</span>
          {!connected && <i className="seg-offline" aria-hidden />}
        </button>
      </nav>

      <div className="topbar-r">
        {tab === 'room' && (
          <>
            <button
              type="button"
              className={'topbar-ic' + (searchOpen ? ' on' : '')}
              onClick={onToggleSearch}
              title="Search messages (⌘F)"
              aria-label={searchOpen ? 'Close search' : 'Search messages'}
              aria-expanded={searchOpen}
            >
              <Search size={14} strokeWidth={1.85} aria-hidden />
            </button>
            {ownAgents.length > 0 && (
              <div className="filter-wrap" ref={filterWrapRef}>
                <span className={'filter-pill' + (isFiltered ? ' on' : '')}>
                  <button
                    ref={filterBtnRef}
                    type="button"
                    className="filter-pill-btn"
                    aria-haspopup="menu"
                    aria-expanded={filterOpen}
                    onClick={() => {
                      setPopOpen(false);
                      setFilterOpen((v) => !v);
                    }}
                  >
                    {isFiltered ? (
                      <>
                        {activeThread !== 'friends' && <Mark name={activeThread} size={18} />}
                        <span>{activeThread === 'friends' ? 'External' : ag(activeThread).label}</span>
                      </>
                    ) : (
                      <>
                        <SlidersHorizontal size={12} strokeWidth={1.9} aria-hidden />
                        <span>Filter</span>
                        <i className="filter-car" aria-hidden>▾</i>
                      </>
                    )}
                  </button>
                  {isFiltered && (
                    <button
                      type="button"
                      className="filter-pill-x"
                      aria-label="Clear filter"
                      onClick={() => {
                        onSelectFilter('all');
                        setFilterOpen(false);
                      }}
                    >
                      <X size={12} strokeWidth={2} aria-hidden />
                    </button>
                  )}
                </span>
                {filterOpen && (
                  <div className="filter-pop" role="menu" aria-label="Filter by agent">
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={activeThread === 'all'}
                      className={'filter-opt' + (activeThread === 'all' ? ' on' : '')}
                      onClick={() => {
                        onSelectFilter('all');
                        setFilterOpen(false);
                      }}
                    >
                      <span className="filter-opt-ic">
                        <AimLogo live={false} />
                      </span>
                      <span>All agents</span>
                      {activeThread === 'all' && <Check size={13} className="filter-chk" aria-hidden />}
                    </button>
                    {ownAgents.map((a) => (
                      <button
                        key={a}
                        type="button"
                        role="menuitemradio"
                        aria-checked={activeThread === a}
                        className={'filter-opt' + (activeThread === a ? ' on' : '')}
                        onClick={() => {
                          onSelectFilter(a);
                          setFilterOpen(false);
                        }}
                      >
                        <Mark name={a} size={20} />
                        <span>{ag(a).label}</span>
                        {activeThread === a && <Check size={13} className="filter-chk" aria-hidden />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </header>
  );
}
