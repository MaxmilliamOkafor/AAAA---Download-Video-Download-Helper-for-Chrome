// Keeps recorded footage and unfinished exports in files on disk.
//
// Chrome holds ordinary in-memory data (Blobs) up to about a tenth of the
// disk and then starts failing. Files in the extension's private file system,
// with the "unlimitedStorage" permission, can use all the free space, so how
// much of a stream can be kept and exported depends on the disk alone.

class ScpFootageStore {
  constructor() {
    this.files = new Map(); // File/Blob -> { name, holds, dropped }
    this.count = 0;
    this.name = `footage-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.dir = this.#open().catch(e => {
      console.warn("StreamClip: no disk storage, keeping footage in memory:", e.message);
      return null;
    });
  }

  async #open() {
    const root = await navigator.storage.getDirectory();
    // Whatever an earlier run left behind belongs to nobody now.
    for await (const name of root.keys()) {
      if (name.startsWith("footage-") && name !== this.name) await root.removeEntry(name, { recursive: true }).catch(() => {});
    }
    return root.getDirectoryHandle(this.name, { create: true });
  }

  // Stores footage and returns the same bytes as a disk-backed Blob. If the
  // disk refuses, the original is returned: memory is better than a loss.
  async put(blob) {
    const dir = await this.dir;
    if (!dir) return blob;
    const name = `s${this.count++}`;
    try {
      const handle = await dir.getFileHandle(name, { create: true });
      const out = await handle.createWritable();
      await out.write(blob);
      await out.close();
      const file = await handle.getFile();
      this.files.set(file, { name, holds: 0, dropped: false });
      return file;
    } catch {
      dir.removeEntry(name).catch(() => {});
      return blob;
    }
  }

  // Footage being exported must survive the buffer dropping it meanwhile.
  hold(blob) {
    const entry = this.files.get(blob);
    if (entry) entry.holds++;
  }

  release(blob) {
    const entry = this.files.get(blob);
    if (entry && --entry.holds <= 0 && entry.dropped) this.#remove(blob, entry);
  }

  drop(blob) {
    const entry = this.files.get(blob);
    if (!entry) return;
    entry.dropped = true;
    if (entry.holds <= 0) this.#remove(blob, entry);
  }

  #remove(blob, entry) {
    this.files.delete(blob);
    this.dir.then(dir => dir.removeEntry(entry.name)).catch(() => {});
  }

  // A file that is written piece by piece: { write(blob), close(), discard() }.
  // Null when there is no disk storage.
  async openExport() {
    const dir = await this.dir;
    if (!dir) return null;
    const name = `x${this.count++}`;
    const handle = await dir.getFileHandle(name, { create: true });
    const out = await handle.createWritable();
    const discard = () => { dir.removeEntry(name).catch(() => {}); };
    return {
      write: blob => out.write(blob),
      close: async () => { await out.close(); return handle.getFile(); },
      discard: async () => { await out.abort().catch(() => {}); discard(); }
    };
  }

  // Bytes the disk can still take, or Infinity when Chrome does not say.
  async free() {
    try {
      const { quota, usage } = await navigator.storage.estimate();
      return Number.isFinite(quota) ? Math.max(0, quota - usage) : Infinity;
    } catch {
      return Infinity;
    }
  }
}

if (typeof globalThis !== "undefined") globalThis.ScpFootageStore = ScpFootageStore;
