/**
 * Random SELECTs over the tables of seen-definition.mjs, the same for a seed,
 * written in the many ways that SQL allows: names bare, quoted and in any
 * case, comments anywhere, joins by word and by comma, a query wherever one
 * may stand. For the server's answer to be compared with a replica's.
 */
const COLUMNS = { pages: ["id", "folder_id", "title", "secret", "rank", "kind"], folders: ["id", "open"], grants: ["page_id", "user_id"] };
const VALUES = ["'a'", "'b'", "'f1'", "'f2'", "'alpha'", "'ALPHA'", "'hidden'", "'guest1'", "'plain'", "0", "1", "3", "NULL"];

export function anyQuery(seed) {
  let state = seed + 1;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const maybe = (chance, text) => (random() < chance ? text() : "");
  const space = () => pick([" ", " ", " ", "\n", "/**/", " /* from grants, */ ", " -- from grants;\n"]);
  const cased = (name) => pick([name, name, name.toUpperCase(), name[0].toUpperCase() + name.slice(1)]);
  const written = (name) => pick([cased, cased, (name) => `"${cased(name)}"`, (name) => `[${name}]`, (name) => `\`${name}\``])(name);
  let made = 0;

  /** The tables after a FROM, each `{ alias, columns }`, and its text. */
  const from = (depth, ctes) => {
    const tables = [];
    const one = () => {
      const alias = pick([`t${++made}`, `t${++made}`, `window${++made}`, `"from ${++made}"`, `[a, b ${++made}]`, `é🙂${++made}`]);
      if (depth > 0 && random() < 0.2) {
        const inner = select(depth - 1, ctes);
        tables.push({ alias, columns: inner.columns });
        return `(${inner.text})${space()}${alias}`;
      }
      const cte = ctes.length && random() < 0.3 ? pick(ctes) : null;
      const table = cte ? cte.name : pick(Object.keys(COLUMNS));
      tables.push({ alias, columns: cte ? cte.columns : COLUMNS[table] });
      return `${cte ? table : written(table)}${space()}${pick(["", "AS "])}${alias}`;
    };
    let text = one();
    for (let more = Math.floor(random() * 3); more > 0; more--) {
      const join = pick([",", ",", " JOIN ", " LEFT JOIN ", " CROSS JOIN ", " RIGHT JOIN ", " FULL JOIN "]);
      text += `${join}${space()}${one()}`;
      if (!/,|CROSS/.test(join) || (join !== "," && random() < 0.5)) text += ` ON ${condition(tables, 0, ctes)}`;
    }
    return { tables, text: random() < 0.1 ? `(${text})` : text };
  };
  const column = (tables) => {
    const { alias, columns } = pick(tables);
    return `${alias}.${written(pick(columns))}`;
  };
  const value = (tables) => (random() < 0.7 ? column(tables) : pick(VALUES));
  const condition = (tables, depth, ctes) => {
    const [a, b] = [column(tables), value(tables)];
    const query = () => select(depth - 1, ctes, 1).text;
    return pick([
      () => `${a} = ${b}`,
      () => `${a} IS DISTINCT FROM ${b}`,
      () => `${a} IS${space()}NOT DISTINCT FROM ${b}`,
      () => `${a} <> ${b} OR ${column(tables)} IS NULL`,
      () => `${a} LIKE '%a%' AND ${column(tables)} NOT IN (${pick(VALUES)}, 'in from')`,
      () => (depth > 0 ? `${a} IN (${query()})` : `${a} IN ('a', 'f1')`),
      () => (depth > 0 ? `${pick(["", "NOT "])}EXISTS (${query()})` : `${a} IS NOT NULL`),
      () => (depth > 0 ? `${a} = (${query()} LIMIT 1)` : `${a} >= ${b}`),
    ])();
  };
  const select = (depth, ctes, width = 1 + Math.floor(random() * 3)) => {
    const { tables, text } = from(depth, ctes);
    const columns = Array.from({ length: width }, (_, at) => `c${at}`);
    const grouped = random() < 0.15;
    const list = columns.map((name) => {
      const what = grouped
        ? pick([() => `count(${column(tables)})`, () => `max(${column(tables)})`, () => "count(*)", () => `count(DISTINCT ${column(tables)})`])()
        : pick([() => column(tables), () => column(tables), () => value(tables), () => (depth > 0 ? `(${select(depth - 1, ctes, 1).text} ORDER BY 1 LIMIT 1)` : column(tables)), () => `count(*) OVER (PARTITION BY ${column(tables)})`, () => `CASE WHEN ${column(tables)} THEN 1 ELSE 2 END`])();
      return `${what} AS ${name}`;
    });
    const where = maybe(0.6, () => `${space()}WHERE${space()}${condition(tables, depth, ctes)}`);
    let query = `SELECT ${maybe(0.25, () => "DISTINCT ")}${list.join(",")}${space()}FROM${space()}${text}${where}`;
    if (depth > 0 && random() < 0.15) query = `SELECT * FROM (${query} ${pick(["UNION", "UNION ALL", "EXCEPT", "INTERSECT"])} ${select(depth - 1, ctes, width).text})`;
    return { text: query, columns };
  };

  const ctes = [];
  for (let more = pick([0, 0, 1, 2]); more > 0; more--) {
    const { text, columns } = select(1, [...ctes]);
    ctes.push({ name: pick([`seen${++made}`, `"in ${++made}"`]), columns, text });
  }
  const { text } = select(2, ctes);
  const heads = ctes.map(({ name, text }) => `${name} AS ${pick(["", "MATERIALIZED ", "NOT MATERIALIZED "])}(${text})`);
  return `${maybe(0.1, () => "/* with */ ")}${heads.length ? `${pick(["WITH", "with", "WITH RECURSIVE"])}${space()}${heads.join(", ")} ` : ""}${text}${maybe(0.1, () => ";")}`;
}
