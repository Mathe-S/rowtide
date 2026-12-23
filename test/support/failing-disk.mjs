/**
 * A disk that fails under SQLite, in Node. It answers as sqlite-wasm's SAH
 * pool does in a browser (sectors of 4096, no shared memory, `SQLITE_IOERR`
 * for a write that didn't work), over byte arrays. An error thrown in front of
 * SQLite, as in `diskFiles`, leaves its transaction open. One from below often
 * makes SQLite end the transaction by itself.
 *
 * `state.hook(op, path)` is called before each write, sync, truncate and
 * delete. It may throw (the disk failed), or keep a `copy()` (what a worker
 * killed there leaves).
 */

let installed = 0;

export function failingDisk(sqlite3) {
  const { capi, wasm } = sqlite3;
  const name = `failing-disk-${++installed}`;
  const state = { files: new Map(), hook: null };
  const open = new Map();
  const at = (pFile) => open.get(Number(pFile));
  const guarded = (run, rc = capi.SQLITE_IOERR) => {
    try {
      return run() ?? 0;
    } catch {
      return rc;
    }
  };
  const size = (path, length) => {
    const held = state.files.get(path);
    const next = new Uint8Array(length);
    next.set(held.subarray(0, Math.min(held.length, length)));
    state.files.set(path, next);
    return next;
  };
  const io = new capi.sqlite3_io_methods();
  io.$iVersion = 1;
  sqlite3.vfs.installVfs({
    io: {
      struct: io,
      methods: {
        xCheckReservedLock: (_, pOut) => (wasm.poke32(pOut, 0), 0),
        xClose: (pFile) => (open.delete(Number(pFile)), 0),
        xDeviceCharacteristics: () => capi.SQLITE_IOCAP_UNDELETABLE_WHEN_OPEN,
        xFileControl: () => capi.SQLITE_NOTFOUND,
        xFileSize: (pFile, pOut) => (wasm.poke64(pOut, BigInt(state.files.get(at(pFile)).length)), 0),
        xLock: () => 0,
        xUnlock: () => 0,
        xSectorSize: () => 4096,
        xSync: (pFile) => guarded(() => state.hook?.("sync", at(pFile))),
        xTruncate: (pFile, length) => guarded(() => (state.hook?.("truncate", at(pFile)), void size(at(pFile), Number(length)))),
        xRead: (pFile, pDest, n, offset) => {
          const bytes = state.files.get(at(pFile)).subarray(Number(offset), Number(offset) + n);
          wasm.heap8u().set(bytes, Number(pDest));
          if (bytes.length === n) return 0;
          wasm.heap8u().fill(0, Number(pDest) + bytes.length, Number(pDest) + n);
          return capi.SQLITE_IOERR_SHORT_READ;
        },
        xWrite: (pFile, pSrc, n, offset) =>
          guarded(() => {
            const path = at(pFile);
            state.hook?.("write", path);
            const end = Number(offset) + n;
            const bytes = state.files.get(path).length < end ? size(path, end) : state.files.get(path);
            bytes.set(wasm.heap8u().subarray(Number(pSrc), Number(pSrc) + n), Number(offset));
          }),
      },
    },
  });
  const vfs = new capi.sqlite3_vfs();
  const base = new capi.sqlite3_vfs(capi.sqlite3_vfs_find(null));
  vfs.$iVersion = 2;
  vfs.$szOsFile = capi.sqlite3_file.structInfo.sizeof;
  vfs.$mxPathname = 512;
  vfs.$zName = wasm.allocCString(name);
  vfs.$xRandomness = base.$xRandomness;
  let unnamed = 0;
  sqlite3.vfs.installVfs({
    vfs: {
      struct: vfs,
      methods: {
        xAccess: (_, zName, __, pOut) => (wasm.poke32(pOut, state.files.has(wasm.cstrToJs(zName)) ? 1 : 0), 0),
        xCurrentTime: (_, pOut) => (wasm.poke(pOut, 2440587.5 + Date.now() / 864e5, "double"), 0),
        xCurrentTimeInt64: (_, pOut) => (wasm.poke(pOut, 0xbfc83e532200 + Date.now(), "i64"), 0),
        xDelete: (_, zName) => guarded(() => (state.hook?.("delete", wasm.cstrToJs(zName)), void state.files.delete(wasm.cstrToJs(zName)))),
        xFullPathname: (_, zName, nOut, pOut) => (wasm.cstrncpy(pOut, zName, nOut) < nOut ? 0 : capi.SQLITE_CANTOPEN),
        xGetLastError: () => 0,
        xSleep: () => 0,
        xOpen: (_, zName, pFile, flags, pOutFlags) => {
          const path = zName && wasm.peek8(zName) ? wasm.cstrToJs(zName) : `unnamed-${++unnamed}`;
          if (!state.files.has(path)) {
            if (!(flags & capi.SQLITE_OPEN_CREATE)) return capi.SQLITE_CANTOPEN;
            state.files.set(path, new Uint8Array());
          }
          open.set(Number(pFile), path);
          const file = new capi.sqlite3_file(pFile);
          file.$pMethods = io.pointer;
          file.dispose();
          wasm.poke32(pOutFlags, flags);
          return 0;
        },
      },
    },
  });

  /** As `opfsFiles` has it, over this disk. */
  const files = (root, suffix) => ({
    kind: "opfs",
    async open(path) {
      const db = new sqlite3.oo1.DB({ filename: path, flags: "c", vfs: name });
      try {
        db.exec("PRAGMA locking_mode = EXCLUSIVE");
        db.exec("PRAGMA journal_mode = WAL");
      } catch (error) {
        db.close();
        throw error;
      }
      return db;
    },
    close: (_path, db) => db.close(),
    list: () => [...state.files.keys()].filter((path) => path.startsWith(root) && path.endsWith(suffix)),
    remove(path) {
      for (const held of [...state.files.keys()]) if (held === path || held.startsWith(`${path}-`)) state.files.delete(held);
    },
    release() {},
  });
  const copy = () => new Map([...state.files].map(([path, bytes]) => [path, bytes.slice()]));
  return { state, files, copy };
}
