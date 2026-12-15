import type { ReactNode } from 'react';
import { CheckIcon } from '@salilvnair/dui';
import './SideRail.css';

/**
 * A page with a full-height list on the left and what is picked on the right (DDL, DML, MCP Servers): every choice in
 * sight with its icon and what it does, instead of a dropdown. Both sides scroll on their own; on a narrow window the
 * list sits on top.
 */
export type RailItem = { id: string; icon: ReactNode; title: string; desc?: string; dot?: 'on' | 'off' | 'busy'; tag?: string };
export type RailGroup = { title: string; items: RailItem[]; foot?: ReactNode };

export function SideRail({ groups, value, onPick, top, label, children }: {
  groups: RailGroup[]; value: string; onPick: (id: string) => void; top?: ReactNode; label: string; children: ReactNode;
}) {
  return (
    <div className="sr">
      <nav className="sr-rail" aria-label={label}>
        {top}
        {groups.map(g => (
          <div key={g.title} className="sr-group">
            <div className="sr-title">{g.title}</div>
            {g.items.map(i => (
              <button key={i.id} type="button" className={`sr-item${i.id === value ? ' is-on' : ''}`} aria-current={i.id === value ? 'true' : undefined} onClick={() => onPick(i.id)}>
                <span className="sr-icon">{i.icon}</span>
                <span className="sr-text"><b>{i.title}{i.dot && <span className={`sr-dot sr-dot--${i.dot}`} title={{ on: 'Connected', off: 'Not reachable', busy: 'Connecting' }[i.dot]} />}{i.tag && <span className="sr-tag">{i.tag}</span>}</b>{i.desc && <small>{i.desc}</small>}</span>
                {i.id === value && <CheckIcon size={14} className="sr-check" />}
              </button>
            ))}
            {g.foot}
          </div>
        ))}
      </nav>
      <div className="sr-main">{children}</div>
    </div>
  );
}

/** The heading of the right side: what is picked, and what it does */
export function RailHead({ title, desc, right }: { title: ReactNode; desc?: ReactNode; right?: ReactNode }) {
  return <div className="sr-head"><div><h2>{title}</h2>{desc && <span>{desc}</span>}</div>{right && <div className="sr-head-right">{right}</div>}</div>;
}
