/** Who this browser is to the demo. The server knows by a cookie; the page keeps the name so that it can open offline. */

const KEY = "rowtide-demo:person";

export const lastPerson = (): string | null => localStorage.getItem(KEY);

async function ask<T>(path: string): Promise<T> {
  const response = await fetch(path, { method: "POST" });
  const body = (await response.json()) as T & { problem?: string };
  if (!response.ok) throw new Error(body.problem ?? "The demo can't be reached.");
  return body;
}

export async function visit(): Promise<{ person: string; token: string }> {
  const session = await ask<{ person: string; token: string }>("/api/session");
  localStorage.setItem(KEY, session.person);
  return session;
}

export const startBoard = async (): Promise<string> => (await ask<{ name: string }>("/api/boards")).name;

const COLOURS = ["Amber", "Blue", "Copper", "Green", "Grey", "Ivory", "Olive", "Plum", "Red", "Silver", "Teal", "White"];
const ANIMALS = ["Badger", "Crane", "Deer", "Fox", "Hare", "Heron", "Lynx", "Mole", "Otter", "Owl", "Seal", "Stoat", "Swan", "Tern", "Toad", "Wren"];

/** A made-up name for a visitor: the demo asks for none. */
export function nameOf(person: string): string {
  if (person === "demo") return "the demo";
  const number = parseInt(person.slice(-6), 16) || 0;
  return `${COLOURS[number % COLOURS.length]} ${ANIMALS[Math.floor(number / COLOURS.length) % ANIMALS.length]}`;
}
