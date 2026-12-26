/**
 * What a card's title may not say. Everyone with a board's link reads its
 * cards, so the server turns down what a demo doesn't need. This file is
 * the server's alone: a page shows the card at once, and the refusal undoes
 * it.
 */

/** Words that are turned down, turned by 13 letters so that no one has to read them here. */
const WORDS = "shpx fuvg phag ovgpu nffubyr qvpx pbpx chffl juber fyhg jnax cbea anmv uvgyre encr encvfg avttre avttn snttbg ergneq genaal xvxr fcvp puvax cnxv xlf fcnz"
  .split(" ")
  .map((word) => word.replace(/[a-z]/g, (letter) => String.fromCharCode(((letter.charCodeAt(0) - 97 + 13) % 26) + 97)));

const LOOKALIKES: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s", "!": "i" };

/** The title as plain letters: no accents, no digits standing for letters, no marks between them. */
const plain = (title: string) =>
  title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[013457@$!]/g, (char) => LOOKALIKES[char] ?? char);

/** Why a title is turned down, or null. */
export function refusedTitle(title: string): string | null {
  // Letters of the Latin script, digits and everyday marks: no hidden characters, no look-alike alphabets, no pictures.
  if (!/^[\p{Script=Latin}\p{M}\d .,:;!?'"()&+/#%-]+$/u.test(title)) return "Use letters, digits and everyday punctuation.";
  if (/:\/\/|\bwww\b|[a-z0-9-]\.[a-z]{2,}/i.test(title)) return "The demo takes no links or addresses.";
  if (title.replace(/[ .()+-]/g, "").search(/\d{6}/) !== -1) return "The demo takes no long numbers.";
  const letters = plain(title);
  const words = letters.split(/[^a-z]+/);
  // A word on its own, or spelled out with spaces and marks between its letters.
  const spelled = words.every((word) => word.length <= 2) ? words.join("") : "";
  if (WORDS.some((word) => words.some((said) => said === word || said === `${word}s` || (word.length > 4 && said.startsWith(word))) || spelled.includes(word)))
    return "The demo doesn't take that word.";
  return null;
}
