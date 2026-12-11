import { Component, Fragment, createElement, options, render } from 'preact';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

const prevVnode = options.vnode;
options.vnode = (vnode: any) => {
  const p = vnode.props;
  if (p && typeof vnode.type === 'string') {
    if (p.onChange && !p.onInput && (vnode.type === 'textarea' || (vnode.type === 'input' && p.type !== 'checkbox' && p.type !== 'radio' && p.type !== 'file'))) {
      p.onInput = p.onChange;
      delete p.onChange;
    }
    if (p.onDoubleClick) { p.onDblClick = p.onDoubleClick; delete p.onDoubleClick; }
    if (p.htmlFor) { p.for = p.htmlFor; delete p.htmlFor; }
    if (p.defaultValue !== undefined && p.value === undefined) { p.value = p.defaultValue; delete p.defaultValue; }
  }
  prevVnode?.(vnode);
};

export { Fragment, createElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState };

export const StrictMode = ({ children }: any) => children;
export const Suspense = ({ children }: any) => children;

export function createRoot(container: Element) {
  return {
    render(node: any) { render(node, container); },
    unmount() { render(null, container); },
  };
}

export function lazy<T extends (...args: any[]) => any>(loader: () => Promise<{ default: T }>) {
  let Comp: T | null = null;
  let prom: Promise<any> | null = null;
  return function LazyWrapper(props: any) {
    const [, setTick] = useState(0);
    useEffect(() => {
      if (Comp) return;
      let alive = true;
      (prom ??= loader().then((m) => { Comp = m.default; })).then(() => { if (alive) setTick((x) => x + 1); });
      return () => { alive = false; };
    }, []);
    return Comp ? createElement(Comp as any, props) : null;
  };
}

function shallowEq(a: any, b: any) {
  for (const k in a) if (k !== '__source' && !(k in b)) return false;
  for (const k in b) if (k !== '__source' && a[k] !== b[k]) return false;
  return true;
}

export function memo<T extends (...args: any[]) => any>(Comp: T): T {
  return class Memo extends Component<any> {
    shouldComponentUpdate(next: any) { return !shallowEq(this.props, next); }
    render(props: any) { return createElement(Comp as any, props); }
  } as unknown as T;
}

export default {
  Fragment, createElement, StrictMode, Suspense, createRoot, lazy, memo,
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
};
