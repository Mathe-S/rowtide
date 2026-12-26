import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { Column } from "./parts";

/**
 * Dragging a card with a mouse, a pen or a finger. The card's own place
 * opens up where it would land, and a copy follows the pointer. A finger
 * has to rest on the card first, so that a swipe still scrolls.
 *
 * The page marks what this looks for: `data-column` on a column,
 * `data-list` on its scrolling list and `data-id` on a card in it.
 */

export type Landing = { column: Column; before: string | null };
export type Drag = Landing & { id: string; width: number };

const START_PX = 5;
const REST_MS = 220;
const EDGE_PX = 56;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

type Held = { id: string; card: HTMLElement; pointer: number; startX: number; startY: number; x: number; y: number; grabX: number; grabY: number; height: number; width: number };

/** Where a card's middle at (x, y) would land: from where cards are laid out, not from where a running animation shows them. */
function landingAt(board: HTMLElement, id: string, x: number, y: number): Landing | null {
  let nearest: { column: HTMLElement; far: number } | null = null;
  for (const column of board.querySelectorAll<HTMLElement>("[data-column]")) {
    const { left, right } = column.getBoundingClientRect();
    const far = Math.max(left - x, x - right, 0);
    if (!nearest || far < nearest.far) nearest = { column, far };
  }
  const list = nearest?.column.querySelector<HTMLElement>("[data-list]");
  if (!nearest || !list) return null;
  const top = list.getBoundingClientRect().top - list.scrollTop;
  const after = [...list.querySelectorAll<HTMLElement>("[data-id]")].find((card) => card.dataset.id !== id && y < top + card.offsetTop + card.offsetHeight / 2);
  return { column: nearest.column.dataset.column as Column, before: after?.dataset.id ?? null };
}

export function useDrag(board: RefObject<HTMLElement | null>, ghost: RefObject<HTMLElement | null>, drop: (id: string, landing: Landing) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const held = useRef<Held | null>(null);
  const active = useRef<Drag | null>(null);
  const dropping = useRef(drop);
  useEffect(() => {
    dropping.current = drop;
  });

  const show = (next: Drag | null) => {
    active.current = next;
    setDrag(next);
  };
  const follow = () => {
    const from = held.current;
    if (from && ghost.current) ghost.current.style.transform = `translate(${from.x - from.grabX}px, ${from.y - from.grabY}px)`;
  };
  // The copy is there after the render that starts the drag.
  useLayoutEffect(follow, [drag !== null]);

  const listening = useRef<(() => void) | null>(null);
  useEffect(() => {
    // A finger that carries a card doesn't scroll. There from the start: a browser asks before the touch whether anyone may stop it.
    const still = (event: Event) => active.current && event.preventDefault();
    window.addEventListener("touchmove", still, { passive: false });
    return () => {
      window.removeEventListener("touchmove", still);
      listening.current?.();
    };
  }, []);

  /** For a card's `onPointerDown`. */
  const grab = (id: string) => (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || held.current || (event.target as Element).closest("button, input, a")) return;
    const card = event.currentTarget;
    const { left, top, width, height } = card.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    held.current = { id, card, pointer: event.pointerId, startX: x, startY: y, x, y, grabX: x - left, grabY: y - top, width, height };
    const touch = event.pointerType === "touch";
    let frame = 0;

    const start = () => {
      const from = held.current;
      if (!from || !board.current) return;
      const landing = landingAt(board.current, id, from.x, from.y - from.grabY + from.height / 2);
      if (!landing) return;
      show({ id, width: from.width, ...landing });
      if (touch) navigator.vibrate?.(8);
      frame = requestAnimationFrame(tick);
    };
    const aim = () => {
      const [from, now] = [held.current, active.current];
      if (!from || !now || !board.current) return;
      const landing = landingAt(board.current, id, from.x, from.y - from.grabY + from.height / 2);
      if (landing && (landing.column !== now.column || landing.before !== now.before)) show({ ...now, ...landing });
    };
    /** Scrolls the list, or a narrow screen's columns, under a pointer near its edge. */
    const tick = () => {
      const from = held.current;
      if (!from || !active.current || !board.current) return;
      const pull = (at: number, low: number, high: number) => (at < low + EDGE_PX ? at - low - EDGE_PX : at > high - EDGE_PX ? at - high + EDGE_PX : 0) / 5;
      const list = board.current.querySelector<HTMLElement>(`[data-column="${active.current.column}"] [data-list]`);
      if (list) {
        const { top, bottom } = list.getBoundingClientRect();
        list.scrollTop += Math.max(-14, Math.min(14, pull(from.y, top, bottom)));
      }
      const { left, right } = board.current.getBoundingClientRect();
      board.current.scrollLeft += Math.max(-14, Math.min(14, pull(from.x, left, right)));
      aim();
      frame = requestAnimationFrame(tick);
    };

    const move = (event: globalThis.PointerEvent) => {
      const from = held.current;
      if (!from || event.pointerId !== from.pointer) return;
      from.x = event.clientX;
      from.y = event.clientY;
      if (active.current) return follow();
      const far = Math.hypot(from.x - from.startX, from.y - from.startY);
      if (touch ? far > START_PX * 2 : far > START_PX) touch ? stop() : start();
    };
    const up = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== held.current?.pointer) return;
      aim();
      const landing = active.current;
      stop(true);
      if (landing) dropping.current(id, { column: landing.column, before: landing.before });
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !active.current) return;
      event.preventDefault();
      event.stopPropagation();
      stop();
    };
    const still = (event: Event) => active.current && event.preventDefault();
    const cancel = () => stop();
    const resting = touch ? setTimeout(start, REST_MS) : undefined;

    /** Ends it. The copy glides to where the card is, and then goes. */
    const stop = (dropped = false) => {
      clearTimeout(resting);
      cancelAnimationFrame(frame);
      listening.current?.();
      listening.current = null;
      held.current = null;
      if (!active.current) return;
      const slot = dropped ? board.current?.querySelector<HTMLElement>(`[data-id="${id}"]`) : null;
      if (slot && ghost.current && !calm()) {
        const copy = ghost.current.cloneNode(true) as HTMLElement;
        ghost.current.after(copy);
        const { left, top } = slot.getBoundingClientRect();
        copy.animate([{}, { transform: `translate(${left}px, ${top}px)`, boxShadow: "none" }], { duration: 160, easing: "cubic-bezier(.2,.9,.3,1)" }).finished.finally(() => copy.remove());
      }
      show(null);
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    // Nor does it open the card's menu.
    window.addEventListener("contextmenu", still);
    // A touch belongs to what it began on, also once that has left the page, as a card does that changes columns: the window doesn't hear it then.
    event.target.addEventListener("touchmove", still, { passive: false });
    listening.current = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("contextmenu", still);
      event.target.removeEventListener("touchmove", still);
    };
  };

  return { drag, grab };
}

/** Lets cards glide to their new places, whoever moved them. */
export function useGlide(board: RefObject<HTMLElement | null>) {
  const places = useRef(new Map<string, { column: string; top: number }>());
  useLayoutEffect(() => {
    const before = places.current;
    const now: typeof before = new Map();
    for (const column of board.current?.querySelectorAll<HTMLElement>("[data-column]") ?? []) {
      for (const card of column.querySelectorAll<HTMLElement>("[data-id]")) {
        const id = card.dataset.id!;
        const at = { column: column.dataset.column!, top: card.offsetTop };
        now.set(id, at);
        const was = before.get(id);
        if (!before.size || calm() || (was?.column === at.column && was.top === at.top)) continue;
        if (was?.column !== at.column) {
          card.animate([{ opacity: 0.3, transform: "scale(.97)" }, {}], { duration: 180, easing: "ease-out" });
          continue;
        }
        // From where a running animation shows it.
        const shift = new DOMMatrix(getComputedStyle(card).transform).m42;
        for (const running of card.getAnimations()) running.cancel();
        card.animate([{ transform: `translateY(${was.top + shift - at.top}px)` }, {}], { duration: 200, easing: "cubic-bezier(.2,.9,.3,1)" });
      }
    }
    places.current = now;
  });
}
