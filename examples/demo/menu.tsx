import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

/**
 * The one menu: in the middle of the page for every command, or beside a
 * card for what can be done with it. Type to narrow it, arrows and Enter to
 * choose, Escape to leave.
 */

export type Item = { label: string; group?: string; icon: ReactNode; keys?: string; checked?: boolean; run(): void };
export type Spot = { x: number; y: number };

export function Menu({ title, items, spot, close }: { title: string; items: Item[]; spot?: Spot | undefined; close(): void }) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(() => Math.max(0, items.findIndex((item) => item.checked)));
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const found = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((item) => words.every((word) => `${item.label} ${item.group ?? ""}`.toLowerCase().includes(word)));
  }, [items, query]);
  const chosen = Math.min(at, found.length - 1);

  useLayoutEffect(() => {
    const menu = dialog.current!;
    menu.showModal();
    if (!spot) return;
    // Beside what opened it, and whole on the screen.
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(spot.x, innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(spot.y, innerHeight - height - 8))}px`;
  }, [spot]);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [chosen, found]);

  /** Closed by hand, so that the focus goes back at once: the dialog's own event comes later, and a fast typist's next key before it. */
  const leave = () => {
    dialog.current?.close();
    close();
  };
  const choose = (item: Item | undefined) => {
    if (!item) return;
    leave();
    item.run();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step) setAt((chosen + step + found.length) % Math.max(1, found.length));
    else if (event.key === "Enter") choose(found[chosen]);
    else if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) leave();
    else return;
    event.preventDefault();
  };

  return (
    <dialog ref={dialog} className={spot ? "menu beside" : "menu"} aria-label={title} onClose={close} onClick={(event) => event.target === dialog.current && leave()} onKeyDown={onKeyDown}>
      <input
        role="combobox"
        aria-expanded="true"
        aria-controls={id}
        aria-activedescendant={found[chosen] ? `${id}-${chosen}` : undefined}
        aria-label={title}
        placeholder={title}
        autoComplete="off"
        spellCheck={false}
        autoFocus
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setAt(0);
        }}
      />
      <div role="listbox" id={id} aria-label={title}>
        {found.map((item, index) => (
          <div key={`${item.group} ${item.label} ${index}`}>
            {item.group && item.group !== found[index - 1]?.group ? (
              <p className="group" aria-hidden="true">
                {item.group}
              </p>
            ) : null}
            <div role="option" id={`${id}-${index}`} aria-selected={index === chosen} className="option" onPointerMove={() => setAt(index)} onClick={() => choose(item)}>
              {item.icon}
              <span>{item.label}</span>
              {item.checked ? <em>now</em> : null}
              {item.keys ? <Keys keys={item.keys} /> : null}
            </div>
          </div>
        ))}
        {found.length ? null : <p className="group">Nothing by that name</p>}
      </div>
    </dialog>
  );
}

const MAC = /Mac|iP/.test(navigator.platform);
/** "Mod K" as this computer's keyboard has it. */
export const Keys = ({ keys }: { keys: string }) => (
  <kbd>
    {keys.split(" ").map((key) => (
      <span key={key}>{key === "Mod" ? (MAC ? "⌘" : "Ctrl") : key}</span>
    ))}
  </kbd>
);
