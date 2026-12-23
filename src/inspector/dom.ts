/** The little DOM the panel needs. It has no framework to bring into a page. */

type Child = Node | string | null | false;

/** An element with attributes; one that is false or null is left out, and true is an empty one. */
export function el(tag: string, attributes: { [name: string]: string | number | boolean | null } = {}, ...children: Child[]): HTMLElement {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) if (value !== null && value !== false) element.setAttribute(name, value === true ? "" : String(value));
  element.append(...children.filter((child): child is Node | string => child !== null && child !== false));
  return element;
}

/** Makes `parent` have these children by changing no more than differs, so that focus, scrolling and a selection stay. */
export function patch(parent: Element, children: readonly Node[]) {
  const before = [...parent.childNodes];
  children.forEach((next, at) => {
    const now = before[at];
    if (!now) parent.append(next);
    else if (!same(now, next)) now.replaceWith(next);
  });
  for (const extra of before.slice(children.length)) extra.remove();
}

/** Makes `now` the same as `next`; false when they are of different kinds. */
function same(now: Node, next: Node): boolean {
  if (now.nodeType !== next.nodeType || now.nodeName !== next.nodeName) return false;
  if (!(now instanceof Element) || !(next instanceof Element)) {
    if (now.nodeValue !== next.nodeValue) now.nodeValue = next.nodeValue;
    return true;
  }
  for (const { name } of [...now.attributes]) if (!next.hasAttribute(name)) now.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (now.getAttribute(name) !== value) now.setAttribute(name, value);
  patch(now, [...next.childNodes]);
  return true;
}
