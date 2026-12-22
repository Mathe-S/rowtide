const ODD = [null, true, 0, -1, 1.5, 2 ** 53, 1e308, "", "x", "\u0000", "__proto__", "x".repeat(1001), [], [null], [[]], {}, { t: "delta" }];

const paths = (value, path = []) =>
  value && typeof value === "object" ? [path, ...Object.keys(value).flatMap((key) => paths(value[key], [...path, key]))] : [path];

/**
 * A message with one to three things wrong: a field gone, or a value of
 * another type or size in its place. The message given stays as it is.
 */
export function broken(message, r) {
  let root = structuredClone(message);
  for (let left = 1 + Math.floor(r() * 3); left > 0; left--) {
    const all = paths(root);
    const path = all[Math.floor(r() * all.length)];
    const odd = structuredClone(ODD[Math.floor(r() * ODD.length)]);
    if (!path.length) {
      // The whole message, now and then.
      if (r() < 0.1) root = odd;
      continue;
    }
    const parent = path.slice(0, -1).reduce((at, key) => at?.[key], root);
    if (!parent || typeof parent !== "object") continue;
    if (r() < 0.4) Array.isArray(parent) ? parent.splice(Number(path.at(-1)), 1) : delete parent[path.at(-1)];
    else parent[path.at(-1)] = odd;
  }
  return root;
}
