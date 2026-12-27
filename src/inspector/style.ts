/** The panel's own look. The page's `color-scheme` says whether it is light or dark, which a shadow root inherits. */
export const STYLE = `
:host {
  --ground: light-dark(#fbfcfb, #171a19);
  --raised: light-dark(#eef1ef, #232827);
  --line: light-dark(#d5dad7, #353b39);
  --ink: light-dark(#161a18, #f1f3f1);
  --quiet: light-dark(#56605b, #a5ada9);
  --chosen: light-dark(#1c639f, #8cc8ff);
  --good: light-dark(#1f7a4a, #6fd39b);
  --busy: light-dark(#9a5b00, #f2bd6a);
  --bad: light-dark(#b3261e, #ff9e94);
  all: initial;
  color-scheme: inherit;
  position: fixed;
  inset: auto 0 0 0;
  z-index: 2147483000;
}
*, *::before { box-sizing: border-box; }
.panel {
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  height: min(21rem, 62vh);
  height: min(21rem, 62dvh);
  border-top: 1px solid var(--line);
  background: var(--ground);
  color: var(--ink);
  font: 400 13px/1.45 system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
  animation: rise 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
@keyframes rise { from { transform: translateY(12px); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .panel { animation: none; } }
h2, p, dl, dd, ul { margin: 0; padding: 0; }
h2 { font-size: 13px; font-weight: 650; }
header, [role="tablist"] { display: flex; align-items: center; gap: 12px; padding: 0 12px; }
header { flex-wrap: wrap; min-height: 40px; padding-block: 6px; }
header label { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; cursor: pointer; }
header .space { flex: 1; }
header code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
button, select, input { font: inherit; color: inherit; accent-color: var(--chosen); }
button { border: 0; border-radius: 6px; background: none; cursor: pointer; }
button:hover { background: var(--raised); }
select { max-width: 60vw; min-height: 28px; padding: 0 6px; border: 1px solid var(--line); border-radius: 6px; background: var(--ground); }
::selection { background: light-dark(#cfe3f5, #2c4a66); }
:focus-visible { outline: 2px solid var(--chosen); outline-offset: 1px; }
.close { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; }
.state { display: inline-flex; align-items: center; gap: 6px; }
.state::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.good::before { color: var(--good); }
.busy::before { color: var(--busy); }
.bad::before { color: var(--bad); }
.bad { color: var(--bad); }
[role="tablist"] { gap: 4px; overflow-x: auto; border-bottom: 1px solid var(--line); }
[role="tab"] { flex: none; min-height: 32px; padding: 0 10px; border-radius: 6px 6px 0 0; color: var(--quiet); }
[role="tab"][aria-selected="true"] { color: var(--ink); font-weight: 600; box-shadow: inset 0 -2px 0 var(--chosen); }
[role="tab"]::selection { background: light-dark(#cfe3f5, #2c4a66); }
:focus-visible { outline-offset: -2px; }
[role="tabpanel"] { overflow: auto; scrollbar-color: var(--line) transparent; padding: 12px; overscroll-behavior: contain; }
/* The name and the switches in one row, the replica and its state in another. */
@media (max-width: 40rem) {
  header { row-gap: 2px; }
  header h2, header .space { order: -2; }
  header label, header .close { order: -1; }
  header code, header select { flex: 1 1 9rem; }
}
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: 16px 32px; }
h3 { margin: 0 0 4px; font-size: 13px; font-weight: 650; }
dl > div { display: flex; justify-content: space-between; gap: 16px; padding: 2px 0; }
dt { color: var(--quiet); }
dd { text-align: right; overflow-wrap: anywhere; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 4px 16px 4px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
th { color: var(--quiet); font-weight: 500; white-space: nowrap; }
td.number, th.number { text-align: right; }
td { overflow-wrap: anywhere; }
.rows td, .rows th { max-width: 22rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* The lists of writes, one under the other: their columns line up, and on a narrow page they scroll sideways before a word breaks. */
.writes th:nth-child(-n + 3) { width: 7rem; }
.writes th:nth-child(4) { width: 17rem; }
.writes th:nth-child(5) { width: 9rem; }
.writes td:nth-child(-n + 3), .writes td code:not(.long) { white-space: nowrap; }
.long { display: block; min-width: 13rem; }
@media (max-width: 40rem) { .writes td, .writes th { padding-right: 10px; } }
code { font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
.quiet { color: var(--quiet); }
.table { padding: 2px 6px; margin-left: -6px; text-align: left; }
.table[aria-expanded="true"] { background: var(--raised); font-weight: 600; }
.under { margin: 16px 0 6px; }
.part { margin: 20px 0 6px; }
.part:first-child { margin-top: 0; }
.part + .quiet { margin: 0; }
`;
