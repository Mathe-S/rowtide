import { refusalText } from "@rowtide/sync/drizzle/react";
import { useLateOutcomes } from "@rowtide/sync/react";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { useQuery, useReplica, useStatus, useSync, useWrite, type Card } from "./client";
import { useDrag, useGlide, type Landing } from "./drag";
import { ColumnIcon, Face, Mark, PriorityIcon, Sign, type IconName } from "./icons";
import { Keys, Menu, type Item, type Spot } from "./menu";
import { offlineSwitch } from "./network";
import { COLUMNS, MAX_TITLE, PRIORITIES, type Column } from "./parts";
import { Status } from "./status";
import { nameOf } from "./visit";

/** The board's page: its columns and cards, the keys, the menu, and what each write came to. */

export const TITLES: Record<Column, string> = { todo: "To do", doing: "Doing", done: "Done" };

type Change = { id: string; title?: string; priority?: number; column?: Column; before?: string };
type Open = { list: "all" | "card" | "status" | "priority" | "keys"; id?: string; spot?: Spot };

/** The cards as they will be with a change: shown until the replica has it, a few milliseconds later. */
function changed(cards: Card[], { id, before, ...values }: Change): Card[] {
  const card = cards.find((card) => card.id === id);
  if (!card) return cards;
  const now = { ...card, ...values };
  if (!before) return cards.map((each) => (each === card ? now : each));
  const others = cards.filter((each) => each !== card);
  const at = others.findIndex((each) => each.id === before);
  return others.toSpliced(at === -1 ? others.length : at, 0, now);
}

export function Project({ name, person, ended }: { name: string; person: string; ended: ReactNode }) {
  const replica = useReplica(name);
  const { value: stored, error } = useQuery(replica, "list");
  const status = useStatus(replica);
  const sync = useSync();
  const [offline, setOffline] = useOffline();
  const late = useLateOutcomes(replica.handle);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean; undo?: boolean } | null>(null);
  const [held, setHeld] = useState<Change[]>([]);
  /** The card the keys act on: the one with the focus, or under the mouse. */
  const [active, setActive] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState<Column | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [heard, setHeard] = useState("");
  const board = useRef<HTMLDivElement>(null);
  const ghost = useRef<HTMLDivElement>(null);
  /** The card to give the focus once it is where it goes. */
  const focusing = useRef<string | null>(null);
  const undoing = useRef<{ run(): Promise<unknown> }[]>([]);

  const write = useWrite(replica, (end) => {
    if (end.ok) return;
    setNotice({ bad: true, text: end.undone ? `Your copy showed that at once. Then the server refused it, so it was undone: ${refusalText(end.error)}` : refusalText(end.error) });
  });
  // For the demo's checks (../verify/demo.mjs).
  useEffect(() => void Object.assign(window, { replica: replica.handle }), [replica]);
  useEffect(() => {
    if (!notice || notice.bad) return;
    const timer = setTimeout(() => setNotice(null), 6_000);
    return () => clearTimeout(timer);
  }, [notice]);

  const cards = held.reduce(changed, stored ?? []);
  const cardOf = (id: string | null | undefined) => cards.find((card) => card.id === id);
  const inColumn = (column: Column) => cards.filter((card) => card.column === column);
  /** What stands after a card now, to put it back there. */
  const nextOf = (card: Card) => {
    const column = inColumn(card.column);
    return column[column.indexOf(card) + 1]?.id ?? "end";
  };

  // ---- Writes, each with its way back ----------------------------------------------

  const send = async (written: ReturnType<typeof write>, undo?: () => Promise<unknown>) => {
    const step = undo && { run: undo };
    if (step) undoing.current.push(step);
    if (!(await written).ok && step) undoing.current = undoing.current.filter((each) => each !== step);
  };
  const change = (next: Change, undo?: Change): Promise<void> => {
    const clear = () => setHeld((all) => all.filter((each) => each !== next));
    setHeld((all) => [...all, next]);
    const written = write("change", next, { onShown: () => setTimeout(clear, 100) });
    void written.then(clear);
    return send(written, undo && (() => change(undo)));
  };
  const move = (id: string, { column, before }: Landing) => {
    const card = cardOf(id);
    if (!card || (card.column === column && nextOf(card) === (before ?? "end"))) return;
    void change({ id, column, before: before ?? "end" }, { id, column: card.column, before: nextOf(card) });
    const list = inColumn(column).filter((each) => each.id !== id);
    const at = list.findIndex((each) => each.id === before);
    setHeard(`${card.title}: ${TITLES[column]}, ${(at === -1 ? list.length : at) + 1} of ${list.length + 1}`);
  };
  const add = ({ id, title, column, priority }: Omit<Card, "author">, before = "end") => write("add", { id, title, column, priority, before });
  const addNew = (title: string, column: Column) => {
    const id = crypto.randomUUID();
    void send(add({ id, title, column, priority: 0 }), () => write("remove", { id }));
  };
  const remove = (card: Card) => {
    const before = nextOf(card);
    const column = inColumn(card.column);
    focusing.current = (column[column.indexOf(card) + 1] ?? column[column.indexOf(card) - 1])?.id ?? null;
    // Put back by whoever undoes it, so it carries their name then.
    void send(write("remove", { id: card.id }), () => add(card, before));
    setNotice({ text: `Removed "${card.title}"`, undo: true });
  };
  const undo = () => {
    const step = undoing.current.pop();
    if (!step) return setNotice({ text: "Nothing to undo" });
    void step.run();
    setNotice({ text: "Undone" });
  };

  // ---- Dragging ---------------------------------------------------------------------

  const { drag, grab } = useDrag(board, ghost, move);
  const shown = drag ? changed(cards, { id: drag.id, column: drag.column, before: drag.before ?? "end" }) : cards;
  const dragged = cardOf(drag?.id);
  useGlide(board);
  useLayoutEffect(() => {
    if (!focusing.current) return;
    const card = board.current?.querySelector<HTMLElement>(`[data-id="${focusing.current}"]`);
    focusing.current = null;
    card?.focus();
  });

  // ---- The menu ---------------------------------------------------------------------

  const copyLink = () =>
    void navigator.clipboard.writeText(location.href).then(
      () => setNotice({ text: "Link copied. Anyone who has it can use this board." }),
      () => setNotice({ bad: true, text: "The browser didn't allow that. Copy the page's address instead." }),
    );
  /** The package's own panel, loaded by the first one to ask. */
  const inspect = () =>
    void import("@rowtide/sync/inspector").then(
      ({ openInspector }) => sync && openInspector(sync),
      () => setNotice({ bad: true, text: "The inspector couldn't be loaded. Try again when you are online." }),
    );
  const rename = (id: string) => setRenaming(id);
  const beside = (list: Open["list"], id: string): void => {
    const card = board.current?.querySelector(`[data-id="${id}"]`)?.getBoundingClientRect();
    setOpen({ list, id, ...(card ? { spot: { x: card.left + 12, y: card.top + 32 } } : {}) });
  };
  const sign = (name: IconName) => <Sign name={name} />;

  const statusItems = (card: Card): Item[] =>
    COLUMNS.map((column) => ({
      label: TITLES[column],
      icon: <ColumnIcon column={column} />,
      checked: card.column === column,
      run: () => {
        focusing.current = card.id;
        if (column !== card.column) move(card.id, { column, before: null });
      },
    }));
  const priorityItems = (card: Card): Item[] =>
    PRIORITIES.map((label, priority) => ({
      label,
      icon: <PriorityIcon priority={priority} />,
      checked: card.priority === priority,
      run: () => priority !== card.priority && void change({ id: card.id, priority }, { id: card.id, priority: card.priority }),
    }));
  const cardItems = (card: Card, group?: string): Item[] => {
    const named = group ? { group } : {};
    return [
      { ...named, label: "Change status", icon: <ColumnIcon column={card.column} />, keys: "S", run: () => beside("status", card.id) },
      { ...named, label: "Set priority", icon: <PriorityIcon priority={card.priority} />, keys: "P", run: () => beside("priority", card.id) },
      { ...named, label: "Rename", icon: sign("pen"), keys: "Enter", run: () => rename(card.id) },
      { ...named, label: "Remove", icon: sign("bin"), keys: "⌫", run: () => remove(card) },
    ];
  };
  const allItems = (): Item[] => {
    const card = cardOf(open?.id);
    const group = "Board";
    return [
      ...(card ? cardItems(card, card.title) : []),
      { group, label: "New card", icon: sign("plus"), keys: "C", run: () => setAdding(card?.column ?? "todo") },
      { group, label: offline ? "Go online" : "Go offline", icon: sign(offline ? "online" : "offline"), keys: "O", run: () => setOffline(!offline) },
      { group, label: "Undo", icon: sign("undo"), keys: "Mod Z", run: undo },
      { group, label: "Copy the link", icon: sign("link"), run: copyLink },
      { group, label: "Open a second tab", icon: sign("tab"), run: () => window.open(location.href, "_blank") },
      { group, label: "Look inside: the inspector", icon: sign("inspect"), keys: "I", run: inspect },
      { group, label: "Keyboard shortcuts", icon: sign("keys"), keys: "?", run: () => setOpen({ list: "keys" }) },
      ...cards.map((each): Item => ({ group: "Go to a card", label: each.title, icon: <ColumnIcon column={each.column} />, run: () => board.current?.querySelector<HTMLElement>(`[data-id="${each.id}"]`)?.focus() })),
    ];
  };

  // ---- The keys -----------------------------------------------------------------------

  const onKey = (event: KeyboardEvent) => {
    const typing = (event.target as Element).closest("input, textarea");
    if (event.defaultPrevented || drag || (event.target as Element).closest("dialog")) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const done = () => event.preventDefault();
    if (mod && key === "k") return done(), setOpen({ list: "all", ...(active ? { id: active } : {}) });
    if (typing || event.altKey) return;
    if (mod) return key === "z" && !event.shiftKey ? (done(), undo()) : undefined;
    if (key === "c") return done(), setAdding(cardOf(active)?.column ?? "todo");
    if (key === "o") return done(), setOffline(!offline);
    if (key === "i") return done(), inspect();
    if (key === "?") return done(), setOpen({ list: "keys" });

    const card = cardOf(active);
    const [right, down] = ({ ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0], k: [0, -1], j: [0, 1], h: [-1, 0], l: [1, 0] } as Record<string, [number, number]>)[key] ?? [0, 0];
    if (right || down) {
      done();
      if (!card) return void board.current?.querySelector<HTMLElement>("[data-id]")?.focus();
      const list = inColumn(card.column);
      const at = list.indexOf(card);
      const column = COLUMNS[COLUMNS.indexOf(card.column) + right];
      if (event.shiftKey) {
        if (!column || !list[at + down]) return;
        focusing.current = card.id;
        const before = right ? inColumn(column)[at] : list[down > 0 ? at + 2 : at - 1];
        return move(card.id, { column, before: before?.id ?? null });
      }
      // Sideways: the nearest column that has a card.
      let to = down ? list[at + down] : undefined;
      for (let index = COLUMNS.indexOf(card.column) + right; right && !to && COLUMNS[index]; index += right) {
        const there = inColumn(COLUMNS[index]!);
        to = there[Math.min(at, there.length - 1)];
      }
      return void (to && board.current?.querySelector<HTMLElement>(`[data-id="${to.id}"]`)?.focus());
    }
    if (!card) return;
    // Enter on a button presses it.
    if (key === "Enter" && !(event.target as Element).closest("button, a")) return done(), rename(card.id);
    if (key === "s") return done(), beside("status", card.id);
    if (key === "p") return done(), beside("priority", card.id);
    if (key === "Backspace" || key === "Delete") return done(), remove(card);
  };
  const listener = useRef(onKey);
  useEffect(() => {
    listener.current = onKey;
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => void listener.current(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);

  // -------------------------------------------------------------------------------------

  if (status.phase === "forbidden" || error?.code === "forbidden") return ended;
  const target = cardOf(open?.id);
  return (
    <main className="project">
      <header>
        <h1>
          <a href="/">
            <Mark />
            <span>Rowtide demo</span>
          </a>
        </h1>
        <p className="you" title="Your made-up name on this board">
          <Face person={person} />
          <span data-testid="me">{nameOf(person)}</span>
        </p>
        <button type="button" className="quiet wide" onClick={copyLink}>
          <Sign name="link" /> Copy the link
        </button>
        <button type="button" className="quiet wide" onClick={() => window.open(location.href, "_blank")}>
          <Sign name="tab" /> Open a second tab
        </button>
        <button type="button" className="quiet" aria-label="All commands" title="All commands" onClick={() => setOpen({ list: "all", ...(active ? { id: active } : {}) })}>
          <Sign name="search" /> <Keys keys="Mod K" />
        </button>
        <button type="button" className="main" aria-pressed={offline} onClick={() => setOffline(!offline)}>
          <Sign name={offline ? "online" : "offline"} /> {offline ? "Go online" : "Go offline"}
        </button>
      </header>

      {stored ? (
        <div className="columns" ref={board} onPointerLeave={() => setActive(document.activeElement?.closest<HTMLElement>("[data-id]")?.dataset.id ?? null)}>
          {COLUMNS.map((column) => {
            const list = shown.filter((card) => card.column === column);
            return (
              <section key={column} data-column={column} aria-labelledby={column} className={drag?.column === column ? "aimed" : undefined}>
                <h2 id={column}>
                  <ColumnIcon column={column} />
                  {TITLES[column]} <span>{list.length}</span>
                </h2>
                <ul data-list>
                  {list.map((card) => (
                    <li
                      key={card.id}
                      data-id={card.id}
                      data-card={card.title}
                      data-active={active === card.id || undefined}
                      data-dragged={drag?.id === card.id || undefined}
                      className="card"
                      tabIndex={0}
                      aria-label={`${card.title}. ${TITLES[column]}${card.priority ? `, ${PRIORITIES[card.priority]} priority` : ""}, by ${card.author === person ? "you" : nameOf(card.author)}`}
                      onFocus={() => setActive(card.id)}
                      onBlur={() => setActive((now) => (now === card.id ? null : now))}
                      onPointerMove={(event: PointerEvent) => event.pointerType === "mouse" && !drag && setActive(card.id)}
                      onPointerDown={renaming === card.id ? undefined : grab(card.id)}
                      onDoubleClick={() => rename(card.id)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setOpen({ list: "card", id: card.id, spot: { x: event.clientX, y: event.clientY } });
                      }}
                    >
                      {renaming === card.id ? (
                        <TitleForm
                          label="Title"
                          title={card.title}
                          save={(title) => {
                            focusing.current = card.id;
                            setRenaming(null);
                            if (title && title !== card.title) void change({ id: card.id, title }, { id: card.id, title: card.title });
                          }}
                          leave={() => {
                            focusing.current = card.id;
                            setRenaming(null);
                          }}
                        />
                      ) : (
                        <CardFace card={card} person={person} priority={() => beside("priority", card.id)} more={(spot) => setOpen({ list: "card", id: card.id, spot })} />
                      )}
                    </li>
                  ))}
                  {list.length ? null : <li className="empty">Drop a card here</li>}
                </ul>
                {adding === column ? (
                  <NewCard column={column} add={(title) => addNew(title, column)} leave={() => setAdding(null)} />
                ) : (
                  <button type="button" className="add" aria-label={`New card in ${TITLES[column]}`} onClick={() => setAdding(column)}>
                    <Sign name="plus" /> New card
                  </button>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <p className="opening" role={error ? "alert" : undefined}>
          {error ? `The board can't be read: ${refusalText(error)}` : "Opening the board"}
        </p>
      )}

      {drag && dragged ? (
        <div className="card ghost" ref={ghost} style={{ width: drag.width }} aria-hidden="true">
          <CardFace card={dragged} person={person} />
        </div>
      ) : null}

      <footer>
        <Status status={status} offline={offline} inspect={inspect} />
        <p className="about">
          Made-up data only: anyone with the link can read and change it, and it is deleted a day after it was made. Built with <a href="https://github.com/Mathe-S/rowtide">Rowtide</a>.
        </p>
      </footer>

      <div className="notices">
        <p className="notice" role="alert" hidden={!notice?.bad}>
          {notice?.bad ? notice.text : ""}
          <button type="button" onClick={() => setNotice(null)}>
            OK
          </button>
        </p>
        <p className="notice" role="status" hidden={!notice || notice.bad}>
          {notice?.bad ? "" : notice?.text}
          {notice?.undo ? (
            <button type="button" onClick={undo}>
              Undo
            </button>
          ) : null}
        </p>
        {late.outcomes.length ? (
          <p className="notice" role="status">
            {late.outcomes.length === 1 ? "1 change" : `${late.outcomes.length} changes`} from an earlier visit couldn&apos;t be saved.
            <button type="button" onClick={() => late.clear()}>
              OK
            </button>
          </p>
        ) : null}
      </div>
      <p className="heard" aria-live="polite">
        {heard}
      </p>

      {open?.list === "keys" ? <Shortcuts close={() => setOpen(null)} /> : null}
      {open?.list === "all" ? <Menu key="all" title="Search cards and commands" items={allItems()} close={() => setOpen((now) => (now === open ? null : now))} /> : null}
      {open && target && ["card", "status", "priority"].includes(open.list) ? (
        <Menu
          key={open.list}
          title={open.list === "status" ? "Change status" : open.list === "priority" ? "Set priority" : "Change this card"}
          items={open.list === "status" ? statusItems(target) : open.list === "priority" ? priorityItems(target) : cardItems(target)}
          spot={open.spot}
          close={() => setOpen((now) => (now === open ? null : now))}
        />
      ) : null}
    </main>
  );
}

/** What a card shows; with buttons where it can be used. */
export function CardFace({ card, person, priority, more }: { card: Omit<Card, "id">; person: string | null; priority?(): void; more?(spot: Spot): void }) {
  const by = card.author === person ? "you" : nameOf(card.author);
  return (
    <>
      <p className="title">{card.title}</p>
      <div className="facts">
        {priority ? (
          <button type="button" className="icon" aria-label={`Priority: ${PRIORITIES[card.priority]}`} title={PRIORITIES[card.priority]} onClick={priority}>
            <PriorityIcon priority={card.priority} />
          </button>
        ) : (
          <span className="icon">
            <PriorityIcon priority={card.priority} />
          </span>
        )}
        <span className="by">
          <Face person={card.author} /> {by}
        </span>
        {more ? (
          <button
            type="button"
            className="icon more"
            aria-label="Change this card"
            title="Change this card"
            onClick={(event) => {
              const { left, bottom } = event.currentTarget.getBoundingClientRect();
              more({ x: left, y: bottom + 4 });
            }}
          >
            <Sign name="more" />
          </button>
        ) : null}
      </div>
    </>
  );
}

/** Enter saves, Escape leaves, and so does looking elsewhere. */
function TitleForm({ label, title = "", placeholder, save, leave }: { label: string; title?: string; placeholder?: string; save(title: string): void; leave(): void }) {
  const ended = useRef(false);
  return (
    <input
      name="title"
      aria-label={label}
      placeholder={placeholder}
      defaultValue={title}
      maxLength={MAX_TITLE}
      autoComplete="off"
      enterKeyHint="done"
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
        event.preventDefault();
        ended.current = true;
        if (event.key === "Enter") save(event.currentTarget.value.trim());
        else leave();
      }}
      onBlur={(event) => !ended.current && save(event.currentTarget.value.trim())}
    />
  );
}

/** Stays open after a card, for the next one. */
function NewCard({ column, add, leave }: { column: Column; add(title: string): void; leave(): void }) {
  const [count, setCount] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The new card is at the end of the list, above this.
    const list = box.current?.previousElementSibling;
    const timer = setTimeout(() => list?.scrollTo({ top: list.scrollHeight }), 60);
    return () => clearTimeout(timer);
  }, [count]);
  return (
    <div className="card new" ref={box}>
      <input
        aria-label={`New card in ${TITLES[column]}`}
        placeholder="What needs doing?"
        maxLength={MAX_TITLE}
        autoComplete="off"
        enterKeyHint="done"
        autoFocus
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          const input = event.currentTarget;
          if (event.key === "Escape") return leave();
          if (event.key !== "Enter") return;
          event.preventDefault();
          if (!input.value.trim()) return leave();
          add(input.value.trim());
          input.value = "";
          setCount(count + 1);
        }}
        onBlur={(event) => {
          const title = event.currentTarget.value.trim();
          if (title) add(title);
          leave();
        }}
      />
      <p>
        <Keys keys="Enter" /> adds it, <Keys keys="Esc" /> leaves
      </p>
    </div>
  );
}

const SHORTCUTS = [
  ["Mod K", "Search cards and commands"],
  ["C", "New card"],
  ["↑ ↓ ← →", "Go to another card"],
  ["Shift ↑ ↓ ← →", "Move the card"],
  ["Enter", "Rename the card"],
  ["S", "Change its status"],
  ["P", "Set its priority"],
  ["⌫", "Remove it"],
  ["Mod Z", "Undo"],
  ["O", "Go offline, or back online"],
  ["I", "Look inside: the inspector"],
] as const;

function Shortcuts({ close }: { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="shortcuts" aria-labelledby="shortcuts" onClose={close} onClick={(event) => event.target === dialog.current && dialog.current.close()}>
      <div>
        <h2 id="shortcuts">Keyboard shortcuts</h2>
        <button type="button" className="icon" aria-label="Close" onClick={() => dialog.current?.close()}>
          <Sign name="close" />
        </button>
        <p>They act on the card with the focus, or the one under the mouse.</p>
        <dl>
          {SHORTCUTS.map(([keys, does]) => (
            <div key={keys}>
              <dt>{does}</dt>
              <dd>
                <Keys keys={keys} />
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </dialog>
  );
}

function useOffline(): [boolean, (offline: boolean) => void] {
  const [offline, setOffline] = useState(false);
  const network = useRef<ReturnType<typeof offlineSwitch> | null>(null);
  useEffect(() => {
    const made = offlineSwitch(setOffline);
    network.current = made;
    return made.stop;
  }, []);
  return [offline, (next) => network.current?.set(next)];
}
