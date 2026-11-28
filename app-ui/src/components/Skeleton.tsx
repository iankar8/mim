import type { ReactElement } from 'react';

export function AppSkeleton(): ReactElement {
  return (
    <div className="stage">
      <div className="win" aria-busy="true" aria-label="Loading MIM">
        <aside className="side skeleton-side">
          <div className="skel skel-brand" aria-hidden="true" />
          <div className="skel skel-nav" aria-hidden="true" />
          <div className="skel skel-nav" aria-hidden="true" />
          <div className="skel skel-nav" aria-hidden="true" />
          <div className="skel skel-nav" aria-hidden="true" />
          <div className="skel skel-foot" aria-hidden="true" />
        </aside>
        <section className="main">
          <div className="pane">
            <div className="skel skel-head" aria-hidden="true" />
            <div className="skel skel-row" aria-hidden="true" />
            <div className="skel skel-row" aria-hidden="true" />
            <div className="skel skel-row" aria-hidden="true" />
          </div>
        </section>
      </div>
    </div>
  );
}
