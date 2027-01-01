import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * A site's private file system in Node, as far as SQLite's pool of files uses
 * it, with as many open handles as a browser gives a page: WebKit gives 251. A
 * file on which it gave none stays locked there until the worker ends. Over it
 * runs the pool itself, which only the package's browser build has.
 */

const failed = (name, message) => new DOMException(message, name);

class FileSystemHandle {
  constructor(name) {
    this.name = name;
  }
}

class FileSystemSyncAccessHandle {
  #file;
  #closed;

  constructor(file, closed) {
    this.#file = file;
    this.#closed = closed;
  }
  read(into, { at = 0 } = {}) {
    if (this.#file.unreadable) throw failed("UnknownError", "The read failed.");
    const bytes = this.#file.bytes.subarray(at, at + into.byteLength);
    new Uint8Array(into.buffer, into.byteOffset, into.byteLength).set(bytes);
    return bytes.length;
  }
  write(data, { at = 0 } = {}) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (this.getSize() < at + bytes.length) this.truncate(at + bytes.length);
    this.#file.bytes.set(bytes, at);
    return bytes.length;
  }
  truncate(size) {
    const next = new Uint8Array(size);
    next.set(this.#file.bytes.subarray(0, size));
    this.#file.bytes = next;
  }
  getSize() {
    return this.#file.bytes.length;
  }
  flush() {}
  close() {
    this.#closed();
  }
}

class FileSystemFileHandle extends FileSystemHandle {
  kind = "file";
  bytes = new Uint8Array();
  held = false;
  /** Every read of it fails. */
  unreadable = false;
  #files;

  constructor(name, files) {
    super(name);
    this.#files = files;
  }
  async createSyncAccessHandle() {
    await this.#files.waits?.();
    if (this.held) throw failed("InvalidStateError", "The object is in an invalid state.");
    this.#files.take(this);
    return new FileSystemSyncAccessHandle(this, () => this.#files.giveBack(this));
  }
  async getFile() {
    return new Blob([this.bytes]);
  }
}

class FileSystemDirectoryHandle extends FileSystemHandle {
  kind = "directory";
  #files;
  /** By name. */
  entriesIn = new Map();

  constructor(name, files) {
    super(name);
    this.#files = files;
  }
  async #handle(Handle, name, create) {
    if (!this.entriesIn.has(name)) {
      if (!create) throw failed("NotFoundError", "A requested file or directory could not be found.");
      if (Handle === FileSystemFileHandle) this.#files.making?.();
      this.entriesIn.set(name, new Handle(name, this.#files));
    }
    return this.entriesIn.get(name);
  }
  getDirectoryHandle(name, { create = false } = {}) {
    return this.#handle(FileSystemDirectoryHandle, name, create);
  }
  getFileHandle(name, { create = false } = {}) {
    return this.#handle(FileSystemFileHandle, name, create);
  }
  async removeEntry(name) {
    this.#files.removing?.(this.entriesIn.get(name));
    if (!this.entriesIn.has(name)) throw failed("NotFoundError", "A requested file or directory could not be found.");
    if (this.entriesIn.get(name).held) throw failed("NoModificationAllowedError", "The object can not be modified.");
    this.entriesIn.delete(name);
  }
  /** In no order that says how old they are: the pool's names are made up. */
  async *entries() {
    yield* [...this.entriesIn].sort(([a], [b]) => (a < b ? -1 : 1));
  }
  async *keys() {
    for await (const [name] of this.entries()) yield name;
  }
  [Symbol.asyncIterator]() {
    return this.entries();
  }
}

export class PrivateFiles {
  /** How many handles the page's process gives, those it has open, and how often it asked for one more. */
  handles;
  open = new Set();
  refused = new Set();
  refusals = 0;
  /** Called before a file is made, and before one is deleted: may throw, as a full disk does. */
  making = null;
  removing = null;
  /** What a handle waits for, in which time others are asked for. */
  waits = null;
  root = new FileSystemDirectoryHandle("", this);

  constructor({ handles = Number.POSITIVE_INFINITY } = {}) {
    this.handles = handles;
  }
  take(file) {
    file.held = true;
    if (this.open.size >= this.handles) {
      this.refused.add(file);
      this.refusals++;
      throw failed("UnknownError", "Invalid platform file handle");
    }
    this.open.add(file);
  }
  giveBack(file) {
    file.held = false;
    this.open.delete(file);
  }
  /** The worker that has them open ends, closing nothing in SQLite. */
  endWorker() {
    for (const file of [...this.open, ...this.refused]) this.giveBack(file);
    this.refused.clear();
  }
  /** What the browser has as globals. */
  get globals() {
    return { FileSystemHandle, FileSystemFileHandle, FileSystemDirectoryHandle, navigator: { storage: { getDirectory: async () => this.root } } };
  }
  /** The pool's files, by the names the browser sees. */
  async pool(name) {
    return (await (await this.root.getDirectoryHandle(`.${name}`, { create: true })).getDirectoryHandle(".opaque", { create: true })).entriesIn;
  }
  /** What is beside them. */
  async beside(name) {
    return [...(await this.root.getDirectoryHandle(`.${name}`)).entriesIn.keys()].filter((each) => each !== ".opaque");
  }
  /** The file in which the pool has the database at `path`. */
  async fileOf(name, path) {
    return [...(await this.pool(name)).values()].find(({ bytes }) => new TextDecoder().decode(bytes.subarray(0, path.length + 1)) === `${path}\0`);
  }
}

/** SQLite as a new worker of a page loads it. */
export async function browserSqlite() {
  const wasm = createRequire(import.meta.url).resolve("@sqlite.org/sqlite-wasm/sqlite3.wasm");
  const { default: initialize } = await import(/* @vite-ignore */ pathToFileURL(path.join(path.dirname(wasm), "index.mjs")).href);
  const quiet = () => undefined;
  globalThis.sqlite3ApiConfig = { warn: quiet, error: quiet, disable: { vfs: { opfs: true, "opfs-wl": true } } };
  try {
    return await initialize({ wasmBinary: readFileSync(wasm) });
  } finally {
    delete globalThis.sqlite3ApiConfig;
  }
}
