import type { ReactNode } from "react";
import { PRIORITIES, type Column } from "./parts";
import { nameOf } from "./visit";

/** The demo's icons: 16 by 16, one stroke, in the colour of the text around them. */

const Icon = ({ children, className }: { children: ReactNode; className?: string }) => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    {children}
  </svg>
);

const paths = {
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  link: <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.6.6M9.2 6.8a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.6-.6" />,
  tab: <path d="M6 3.5H4A1.5 1.5 0 0 0 2.5 5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5v-2M9 2.5h4.5V7M13.2 2.8 7.5 8.5" />,
  online: <path d="M2 6.2a8.5 8.5 0 0 1 12 0M4.2 8.7a5.4 5.4 0 0 1 7.6 0M6.4 11.1a2.3 2.3 0 0 1 3.2 0M8 13.2v.1" />,
  offline: <path d="M2 2l12 12M4.2 8.7a5.4 5.4 0 0 1 2.6-1.5M2 6.2A8.5 8.5 0 0 1 4.3 4.6M7 3.8a8.5 8.5 0 0 1 7 2.4M6.4 11.1a2.3 2.3 0 0 1 3.2 0M8 13.2v.1" />,
  search: <path d="M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10ZM10.7 10.7 14 14" />,
  more: <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth="2.2" />,
  pen: <path d="M3 13l.6-2.7 7-7a1.3 1.3 0 0 1 1.9 0l.2.2a1.3 1.3 0 0 1 0 1.9l-7 7L3 13Z" />,
  bin: <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5" />,
  inspect: <path d="M2.5 12.5h11M3 9.5l3-4 2.5 2.5L13 3" />,
  undo: <path d="M5.5 3 2.5 6l3 3M2.5 6H10a3.5 3.5 0 0 1 0 7H7" />,
  keys: <path d="M3 4h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM5 6.7h.01M8 6.7h.01M11 6.7h.01M5.5 9.5h5" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  check: <path d="M3.5 8.5l3 3 6-7" />,
};
export type IconName = keyof typeof paths;
export const Sign = ({ name }: { name: IconName }) => <Icon>{paths[name]}</Icon>;

export const ColumnIcon = ({ column }: { column: Column }) => (
  <Icon className={`column-icon ${column}`}>
    <circle cx="8" cy="8" r="5.75" fill={column === "done" ? "currentColor" : "none"} />
    {column === "doing" ? <path d="M8 5a3 3 0 0 1 0 6Z" fill="currentColor" strokeWidth="1" /> : null}
    {column === "done" ? <path d="M5.5 8.2l1.8 1.8 3.3-3.8" className="tick" /> : null}
  </Icon>
);

/** Three bars, as many of them solid as the priority asks; a filled square for urgent. */
export function PriorityIcon({ priority }: { priority: number }) {
  if (priority === 1)
    return (
      <Icon className="urgent">
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" fill="currentColor" />
        <path d="M8 5.2v3.3M8 10.9v.01" className="tick" />
      </Icon>
    );
  if (!PRIORITIES[priority] || priority === 0)
    return (
      <Icon>
        <path d="M3 8h1.5M7.25 8h1.5M11.5 8H13" opacity=".7" />
      </Icon>
    );
  const solid = 5 - priority;
  return (
    <Icon>
      {[0, 1, 2].map((bar) => (
        <rect key={bar} x={2.5 + bar * 4} y={9 - bar * 3} width="2.5" height={4 + bar * 3} rx=".75" fill="currentColor" stroke="none" opacity={bar < solid ? 1 : 0.3} />
      ))}
    </Icon>
  );
}

/** A visitor's made-up name is a colour and an animal: the colour, with the animal's first letter. */
export function Face({ person }: { person: string }) {
  const [colour = "", animal = ""] = nameOf(person).split(" ");
  return (
    <span className={`face ${colour.toLowerCase()}`} aria-hidden="true">
      {person === "demo" ? "" : animal[0]}
    </span>
  );
}

export const Mark = () => (
  <svg viewBox="0 0 26 24" width="22" height="20" aria-hidden="true">
    <rect className="mark-owner" x="6" width="20" height="6" rx="1.5" />
    <rect className="mark-object" y="9" width="20" height="6" rx="1.5" />
    <rect className="mark-member" x="4" y="18" width="20" height="6" rx="1.5" />
  </svg>
);
