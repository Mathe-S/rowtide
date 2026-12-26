import type { Json } from "../core/index.js";
import { Refusal } from "./refusal.js";

/**
 * A method's arguments. They come from a device, so they are checked before
 * the method runs, on the server and in a replica alike. Describe them with
 * the small checks here, or with any schema library that speaks Standard
 * Schema (Zod, Valibot, ArkType), as long as it checks without waiting.
 */

/**
 * One argument's check: returns it, or refuses the call. `undefined` when the
 * caller left it out. An object rather than a function, or TypeScript would
 * lose the types of a check made from another, such as `optional(flag)`.
 */
export type Field<T> = { check(value: Json | undefined, name: string): T };

/** The part of Standard Schema (standardschema.dev) used here. */
export type StandardSchema<T> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<T> | Promise<StandardResult<T>>;
    readonly types?: { readonly input: unknown; readonly output: T } | undefined;
  };
};
type StandardResult<T> = { readonly value: T; readonly issues?: undefined } | { readonly issues: readonly { readonly message: string }[] };

export type ArgsInput = { readonly [name: string]: Field<unknown> } | StandardSchema<unknown>;

type Flat<T> = { [K in keyof T]: T[K] } & {};
type FieldsOf<F> = { [K in keyof F]: F[K] extends Field<infer T> ? T : never };
type OptionalKeys<T> = { [K in keyof T]: undefined extends T[K] ? K : never }[keyof T];

/** The arguments `A` describes; one that may be left out is optional. */
export type ArgsOf<A> = A extends StandardSchema<infer T> ? T : Flat<Omit<FieldsOf<A>, OptionalKeys<FieldsOf<A>>> & Partial<Pick<FieldsOf<A>, OptionalKeys<FieldsOf<A>>>>>;

const refuse = (message: string): never => {
  throw new Refusal("invalid_args", message);
};

/** Text of 1 to `max` characters, matching `pattern` when there is one. */
export const text = (max = 2_000, pattern?: RegExp): Field<string> => ({
  check(value, name) {
    if (typeof value !== "string" || value.length === 0 || value.length > max) return refuse(`${name} must be text of 1 to ${max} characters`);
    // Not `test`: a pattern with the `g` flag would remember where it was.
    return pattern && value.search(pattern) === -1 ? refuse(`${name} isn't in the right form`) : value;
  },
});

/** True or false. */
export const flag: Field<boolean> = { check: (value, name) => (typeof value === "boolean" ? value : refuse(`${name} must be true or false`)) };

/** A whole number from `min` to `max`. */
export const integer = (min: number = Number.MIN_SAFE_INTEGER, max: number = Number.MAX_SAFE_INTEGER): Field<number> => ({
  check: (value, name) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : refuse(`${name} must be a whole number from ${min} to ${max}`),
});

/** One of these texts. */
export const oneOf = <const T extends string>(...values: readonly T[]): Field<T> => ({
  check: (value, name) => values.find((allowed) => allowed === value) ?? refuse(`${name} must be one of ${values.join(", ")}`),
});

/** The same check for an argument that may be left out. */
export const optional = <T>(field: Field<T>): Field<T | undefined> => ({
  check: (value, name) => (value === undefined || value === null ? undefined : field.check(value, name)),
});

/**
 * Text cut in the middle of an emoji holds half a character, which is no text
 * to SQLite: the object and a replica would each store something else, and a
 * row with it in its key couldn't be found by its ID. Both get the
 * replacement character instead.
 */
function wellFormed(value: Json): Json {
  if (typeof value === "string") return value.replace(/[\ud800-\udfff]/gu, "\ufffd");
  if (Array.isArray(value)) return value.map(wellFormed);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, held]) => [wellFormed(name) as string, wellFormed(held)]));
}

/** Checks a call's arguments against their description, or refuses with `invalid_args`. An argument the description doesn't name is dropped. */
export function parseArgs(input: ArgsInput, given: Json): unknown {
  const args = wellFormed(given);
  if ("~standard" in input && typeof input["~standard"] === "object") {
    const result = (input as StandardSchema<unknown>)["~standard"].validate(args);
    if (result instanceof Promise) throw new Error("A method's arguments must be checked without waiting: use a schema with no async part");
    return result.issues ? refuse(result.issues[0]?.message ?? "invalid arguments") : result.value;
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) return refuse("arguments must be an object");
  return Object.fromEntries(
    Object.entries(input as { readonly [name: string]: Field<unknown> }).flatMap(([name, field]) => {
      const value = field.check(Object.hasOwn(args, name) ? args[name] : undefined, name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}
