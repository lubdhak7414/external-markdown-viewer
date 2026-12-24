import { Notice, TFile, MarkdownView, WorkspaceLeaf } from "obsidian";
import type ExternalMarkdownViewer from "./main";
import fs from "fs";
import path from "path";
import os from "os";
import { createHash, randomBytes } from "crypto";
import { resolveSafePath } from "./protocol-handler";

const MIRROR_DIR = "_external-mirror";
// Set on window while an unloaded instance is still writing back.
const UNLOADING = "__externalMarkdownViewerUnloading";
// Side panes that follow the active file; they don't keep a mirror open.
const FOLLOWER_VIEWS = new Set([
  "outline", "backlink", "outgoing-link", "file-properties", "localgraph", "footnotes",
]);
const MAP_FILE = `${MIRROR_DIR}/.mirror-map.json`;
const WRITE_BACK_DEBOUNCE_MS = 400;
// Programs that truncate and then write are otherwise read while still empty.
const RELOAD_DEBOUNCE_MS = 150;
const EMPTY_REREAD_MS = 500;

// null if the bytes are not UTF-8: saving would replace what failed to decode.
function decodeUtf8(raw: Buffer): string | null {
  const text = raw.toString("utf-8");
  return Buffer.from(text, "utf-8").equals(raw) ? text : null;
}

async function readUtf8Strict(file: string): Promise<string | null> {
  return decodeUtf8(await fs.promises.readFile(file));
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// vault.read() always normalizes line endings to "\n"; a raw fs read of the
// original file preserves whatever the file actually uses (e.g. "\r\n" on
// Windows-authored files). Comparisons between the two must normalize both
// sides first, or every external edit looks like a conflict. vault.read() also
// drops a leading byte-order mark, so that is ignored too.
const BOM = "\uFEFF";

function normalizeLineEndings(s: string): string {
  return s.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

// Editors hand back "\n" and no byte-order mark; restore what the file had.
// A file with mixed line endings is written as the editor gives it.
function matchLineEndings(content: string, reference: string): string {
  const allCrlf = reference.includes("\r\n") && !/(^|[^\r])\n/.test(reference);
  const out = allCrlf ? normalizeLineEndings(content).replace(/\n/g, "\r\n") : content;
  return reference.startsWith(BOM) && !out.startsWith(BOM) ? BOM + out : out;
}

// Kept outside the vault, so a synced or downloaded vault cannot know it.
function deviceId(): string {
  const key = "external-markdown-viewer-device";
  let id = window.localStorage.getItem(key);
  if (!id) {
    id = randomBytes(16).toString("hex");
    window.localStorage.setItem(key, id);
  }
  return id;
}

function isMirrorPath(p: string): boolean {
  const parts = p.split(/[/\\]/);
  return parts.length > 1 && parts[0] === MIRROR_DIR && !parts.includes("..");
}

function homeDir(): string | null {
  try {
    return fs.realpathSync(os.homedir());
  } catch {
    return null;
  }
}

interface MirrorEntry {
  originalPath: string;
  mirrorPath: string;
  syncedContent: string;
  originalDirWatcher: fs.FSWatcher | null;
  writeBackTimer: number | null;
  reloadTimer: number | null;
  // Bytes of the original already copied to a conflict file.
  keptRaw: Buffer | null;
  // What this plugin last wrote to the original.
  lastWritten: string | null;
  opened: boolean;
  finalizePromise: Promise<void> | null;
  writing: Promise<void>;
}

export class MirrorManager {
  private plugin: ExternalMarkdownViewer;
  private byMirror = new Map<string, MirrorEntry>();
  private byOriginal = new Map<string, string>();
  private ready: Promise<void> = Promise.resolve();
  private device = deviceId();
  // Map records written by other devices, preserved as they are.
  private foreign: Record<string, unknown> = {};

  constructor(plugin: ExternalMarkdownViewer) {
    this.plugin = plugin;
  }

  private get app() {
    return this.plugin.app;
  }

  private get adapter() {
    return this.app.vault.adapter;
  }

  async onload(): Promise<void> {
    // After a disable/enable or update, the old instance may still be writing
    // back: recovery must not touch its mirrors until it is done.
    const previous = (window as any)[UNLOADING] as Promise<void> | undefined;
    this.ready = Promise.resolve(previous)
      .catch(() => {})
      .then(() => this.recoverOrphans());
    await this.ready;
    this.plugin.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) this.onVaultModify(file);
      })
    );
    this.plugin.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile) this.onVaultRename(file, oldPath);
      })
    );
    this.plugin.registerEvent(
      this.app.workspace.on("layout-change", () => this.onLayoutChange())
    );
    this.plugin.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile) this.onVaultDelete(file);
      })
    );
    // Quit: save and write back, but keep the mirrors. Add a task only when
    // something is pending, because Obsidian shows "Saving..." for any task.
    this.plugin.registerEvent(
      this.app.workspace.on("quit", (tasks) => {
        if (this.hasUnwritten()) tasks.add(() => this.flush());
      })
    );
  }

  onunload(): Promise<void> {
    const done = (async () => {
      // Obsidian autosaves 2 s after typing and never saves a deleted file.
      await this.saveViews();
      for (const entry of [...this.byMirror.values()]) {
        await this.finalize(entry, true);
      }
    })();
    (window as any)[UNLOADING] = done;
    return done;
  }

  // Writes pending editor text to the mirrors and on to the originals.
  async flush(originalPath?: string): Promise<void> {
    await this.saveViews();
    for (const entry of [...this.byMirror.values()]) {
      if (originalPath !== undefined && entry.originalPath !== originalPath) continue;
      const file = this.app.vault.getAbstractFileByPath(entry.mirrorPath);
      if (!(file instanceof TFile) || entry.finalizePromise) continue;
      try {
        await this.writeBack(entry, file);
      } catch (e) {
        new Notice(`Failed to save external file: ${errMsg(e)}`);
      }
    }
  }

  // Every open view of a mirror, whatever its type.
  private mirrorViews(): { view: any; entry: MirrorEntry }[] {
    const found: { view: any; entry: MirrorEntry }[] = [];
    this.app.workspace.iterateAllLeaves((leaf: WorkspaceLeaf) => {
      const view = leaf.view as any;
      const entry = this.byMirror.get(view?.file?.path);
      if (entry) found.push({ view, entry });
    });
    return found;
  }

  private async saveViews(): Promise<void> {
    for (const { view } of this.mirrorViews()) {
      try {
        await view.save?.();
      } catch (e) {
        new Notice(`Failed to save external file: ${errMsg(e)}`);
      }
    }
  }

  private unsavedText(view: any, entry: MirrorEntry): string | null {
    const data: unknown = view.getViewData?.();
    return typeof data === "string" &&
      normalizeLineEndings(data) !== normalizeLineEndings(entry.syncedContent)
      ? data
      : null;
  }

  private hasUnwritten(): boolean {
    return (
      [...this.byMirror.values()].some((e) => e.writeBackTimer !== null) ||
      this.mirrorViews().some(({ view, entry }) => this.unsavedText(view, entry) !== null)
    );
  }

  // Someone else removed the mirror (sync, another device, the user).
  private onVaultDelete(file: TFile): void {
    const entry = this.byMirror.get(file.path);
    if (!entry || entry.finalizePromise) return;
    const text = this.mirrorViews()
      .filter((v) => v.entry === entry)
      .map((v) => this.unsavedText(v.view, entry))
      .find((t) => t !== null);
    this.stopEntry(entry);
    this.byMirror.delete(entry.mirrorPath);
    this.byOriginal.delete(entry.originalPath);
    const name = path.basename(entry.originalPath);
    const kept = `${MIRROR_DIR}/unsaved-${Date.now()}-${file.name}`;
    void (async () => {
      let saved = false;
      if (typeof text === "string") {
        try {
          await this.ensureDir();
          await this.adapter.write(kept, text);
          saved = true;
        } catch {
          /* reported below */
        }
      }
      new Notice(
        saved
          ? `The editing copy of ${name} was removed. Unsaved text was kept in ${kept}`
          : `The editing copy of ${name} was removed. Check that your last edits reached the file.`,
        0
      );
      await this.persistMap();
    })();
  }

  getOriginalForActiveFile(): string | null {
    const active = this.app.workspace.getActiveFile();
    if (!active) return null;
    const entry = this.byMirror.get(active.path);
    return entry ? entry.originalPath : null;
  }

  // True if the file on disk holds what this plugin itself last wrote.
  async isOwnContent(filePath: string): Promise<boolean> {
    try {
      const real = await fs.promises.realpath(filePath);
      const entry = this.byMirror.get(this.byOriginal.get(real) ?? "");
      if (!entry || entry.lastWritten === null) return false;
      const content = await fs.promises.readFile(real, "utf-8");
      return content === entry.lastWritten;
    } catch {
      return false;
    }
  }

  async openExternal(originalPath: string): Promise<void> {
    // A file opened during startup must not race the leftover-mirror cleanup.
    await this.ready;
    // Canonicalize so the same file reached via a symlink, "..", or different
    // casing (Windows/macOS) doesn't get a second, competing mirror.
    try {
      originalPath = await fs.promises.realpath(originalPath);
    } catch {
      /* keep the given path if it can't be resolved */
    }

    // If its tab was just closed, let that finish first: it deletes the mirror,
    // which must not happen to a mirror that has been reopened.
    const closing = this.byMirror.get(this.byOriginal.get(originalPath) ?? "")?.finalizePromise;
    if (closing) await closing;

    const existingMirror = this.byOriginal.get(originalPath);
    if (existingMirror) {
      const existing = this.app.vault.getAbstractFileByPath(existingMirror);
      if (existing instanceof TFile) {
        await this.revealOrOpen(existing);
        return;
      }
      const staleEntry = this.byMirror.get(existingMirror);
      if (staleEntry) this.stopEntry(staleEntry);
      this.byOriginal.delete(originalPath);
      this.byMirror.delete(existingMirror);
    }

    let content: string;
    try {
      const text = await readUtf8Strict(originalPath);
      if (text === null) {
        new Notice(`Not opened, because it is not UTF-8 text: ${path.basename(originalPath)}`);
        return;
      }
      content = text;
    } catch (e) {
      new Notice(`Failed to read external file: ${errMsg(e)}`);
      return;
    }

    await this.ensureDir();
    const mirrorPath = this.computeMirrorPath(originalPath);

    let file = this.app.vault.getAbstractFileByPath(mirrorPath);
    if (file instanceof TFile) {
      // A leftover nobody tracks: if it differs, it may be the only copy of
      // some edits, so move it aside instead of overwriting it.
      if (normalizeLineEndings(await this.app.vault.read(file)) !== normalizeLineEndings(content)) {
        await this.keepAside(mirrorPath);
        file = this.app.vault.getAbstractFileByPath(mirrorPath);
      }
    }
    if (!(file instanceof TFile)) {
      try {
        file = await this.app.vault.create(mirrorPath, content);
      } catch {
        file = this.app.vault.getAbstractFileByPath(mirrorPath);
        if (file instanceof TFile) {
          await this.app.vault.modify(file, content);
        }
      }
    }
    if (!(file instanceof TFile)) {
      new Notice("Could not create the editable mirror file");
      return;
    }

    const entry: MirrorEntry = {
      originalPath,
      mirrorPath,
      syncedContent: content,
      originalDirWatcher: null,
      writeBackTimer: null,
      reloadTimer: null,
      keptRaw: null,
      lastWritten: null,
      opened: false,
      finalizePromise: null,
      writing: Promise.resolve(),
    };
    this.byMirror.set(mirrorPath, entry);
    this.byOriginal.set(originalPath, mirrorPath);
    await this.persistMap();
    this.startOriginalWatch(entry);

    await this.revealOrOpen(file);
    entry.opened = true;
    new Notice(`Editing external file (changes save back): ${path.basename(originalPath)}`);
  }

  private async revealOrOpen(file: TFile): Promise<void> {
    const existing = this.app.workspace
      .getLeavesOfType("markdown")
      .find((l) => l.view instanceof MarkdownView && l.view.file?.path === file.path);
    if (existing) {
      this.app.workspace.revealLeaf(existing);
      this.app.workspace.setActiveLeaf(existing, { focus: true });
      return;
    }
    await this.app.workspace.getLeaf("tab").openFile(file);
  }

  private onVaultModify(file: TFile): void {
    const entry = this.byMirror.get(file.path);
    if (!entry || entry.finalizePromise) return;
    if (entry.writeBackTimer !== null) {
      window.clearTimeout(entry.writeBackTimer);
    }
    entry.writeBackTimer = window.setTimeout(async () => {
      entry.writeBackTimer = null;
      if (entry.finalizePromise) return;
      try {
        await this.writeBack(entry, file);
      } catch (e) {
        new Notice(`Failed to save external file: ${errMsg(e)}`);
      }
    }, WRITE_BACK_DEBOUNCE_MS);
  }

  // Serialized per entry so saves, the close-time flush and reloads of the
  // original can't interleave. Each task must read both files itself: content
  // read before its turn may be stale by the time it runs.
  private enqueue(entry: MirrorEntry, task: () => Promise<void>): Promise<void> {
    entry.writing = entry.writing.then(task, task);
    return entry.writing;
  }

  private writeBack(entry: MirrorEntry, file: TFile): Promise<void> {
    return this.enqueue(entry, async () =>
      this.doWriteBack(entry, await this.app.vault.read(file))
    );
  }

  private async doWriteBack(entry: MirrorEntry, content: string): Promise<void> {
    const next = normalizeLineEndings(content);
    const synced = normalizeLineEndings(entry.syncedContent);
    if (next === synced) return;

    let raw: Buffer | null = null;
    try {
      raw = await fs.promises.readFile(entry.originalPath);
    } catch (e) {
      // A deleted original is recreated; any other read error must not be
      // followed by a blind overwrite.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }

    const current = raw === null ? null : raw.toString("utf-8");

    // Someone else changed the original since the last sync: keep their
    // version next to it before overwriting. If this fails, don't overwrite.
    // A file that is no longer UTF-8 always counts as changed.
    if (raw !== null && current !== null && !entry.keptRaw?.equals(raw)) {
      const onDisk = normalizeLineEndings(current);
      if (decodeUtf8(raw) === null || (onDisk !== synced && onDisk !== next)) {
        const conflictPath = `${entry.originalPath}.conflict-${Date.now()}.md`;
        await fs.promises.writeFile(conflictPath, raw);
        // Their version is safe now. If the write below fails, the retries
        // must not save another copy of it each time.
        entry.syncedContent = current;
        entry.keptRaw = raw;
        new Notice(
          `${path.basename(entry.originalPath)} also changed on disk; that version was saved as ${path.basename(conflictPath)}`
        );
      }
    }

    const output = matchLineEndings(content, current ?? entry.syncedContent);
    entry.lastWritten = output;
    await fs.promises.writeFile(entry.originalPath, output, "utf-8");
    // Only after the write succeeds: a failed write must leave syncedContent
    // stale so finalize/crash-recovery still retries it.
    entry.syncedContent = content;
    entry.keptRaw = null;
    await this.persistMap();
  }

  private startOriginalWatch(entry: MirrorEntry): void {
    try {
      const dir = path.dirname(entry.originalPath);
      const base = path.basename(entry.originalPath);
      const watcher = fs.watch(dir, (_event, filename) => {
        try {
          if (!filename || path.basename(filename) !== base) return;
          this.onOriginalChanged(entry);
        } catch (e) {
          console.error("External Markdown Viewer: mirror watch error", errMsg(e));
        }
      });
      watcher.on("error", (err) => {
        console.error(`External Markdown Viewer: mirror watcher error on ${dir}:`, err);
      });
      entry.originalDirWatcher = watcher;
    } catch {
      entry.originalDirWatcher = null;
    }
  }

  private onOriginalChanged(entry: MirrorEntry): void {
    if (entry.reloadTimer !== null) window.clearTimeout(entry.reloadTimer);
    entry.reloadTimer = window.setTimeout(() => {
      entry.reloadTimer = null;
      this.enqueue(entry, () => this.reloadOriginal(entry)).catch((e) =>
        console.error("External Markdown Viewer: mirror reload error", errMsg(e))
      );
    }, RELOAD_DEBOUNCE_MS);
  }

  private async reloadOriginal(entry: MirrorEntry): Promise<void> {
    let originalContent: string | null;
    try {
      originalContent = await readUtf8Strict(entry.originalPath);
      if (originalContent === "" && entry.syncedContent !== "") {
        // Possibly a writer that paused right after truncating: look again.
        await new Promise((r) => window.setTimeout(r, EMPTY_REREAD_MS));
        originalContent = await readUtf8Strict(entry.originalPath);
      }
    } catch {
      return;
    }
    if (originalContent === null) {
      new Notice(
        `Not reloaded, because it is no longer UTF-8 text: ${path.basename(entry.originalPath)}. Editing here keeps a copy of it first.`
      );
      return;
    }
    if (normalizeLineEndings(originalContent) === normalizeLineEndings(entry.syncedContent)) return;
    const file = this.app.vault.getAbstractFileByPath(entry.mirrorPath);
    if (!(file instanceof TFile)) return;
    let mirrorContent: string;
    try {
      mirrorContent = await this.app.vault.read(file);
    } catch {
      return;
    }
    if (normalizeLineEndings(mirrorContent) === normalizeLineEndings(entry.syncedContent)) {
      await this.app.vault.modify(file, originalContent);
      // Only after the modify succeeds: a failed adoption must leave
      // syncedContent stale so the close-time flush doesn't write the old
      // mirror content over the newer original.
      entry.syncedContent = originalContent;
      await this.persistMap();
      new Notice(`Reloaded external changes: ${path.basename(entry.originalPath)}`);
    } else {
      new Notice(
        `External file changed on disk; your editor copy is kept (save to overwrite): ${path.basename(entry.originalPath)}`
      );
    }
  }

  private onVaultRename(file: TFile, oldPath: string): void {
    const entry = this.byMirror.get(oldPath);
    if (!entry || entry.finalizePromise) return;
    this.byMirror.delete(oldPath);
    entry.mirrorPath = file.path;
    this.byMirror.set(file.path, entry);
    this.byOriginal.set(entry.originalPath, file.path);
    if (file.path.startsWith(MIRROR_DIR + "/")) {
      // Renamed within the mirror folder: keep tracking under the new path.
      this.persistMap();
      return;
    }
    // Moved out of the mirror folder: the user is keeping it as a vault note.
    // Flush pending edits back to the original, then stop tracking — and
    // don't delete the file the user just moved.
    new Notice(
      `${file.name} is now a vault note; it no longer syncs to ${path.basename(entry.originalPath)}`
    );
    this.finalize(entry, false);
  }

  private onLayoutChange(): void {
    const open = new Set<string>();
    this.app.workspace.iterateAllLeaves((leaf: WorkspaceLeaf) => {
      // getViewState() also covers other view types and tabs not yet loaded.
      const viewState = leaf.getViewState();
      const file = viewState.state?.file;
      if (typeof file === "string" && !FOLLOWER_VIEWS.has(viewState.type)) {
        open.add(file);
      }
    });
    for (const entry of [...this.byMirror.values()]) {
      if (entry.opened && !open.has(entry.mirrorPath)) {
        this.finalize(entry, true);
      }
    }
  }

  // Dedupes concurrent finalize() calls on the same entry (e.g. onLayoutChange
  // firing a fire-and-forget finalize just before onunload awaits one) so that
  // every caller observes the same real completion instead of a second call
  // returning instantly while the first is still writing back.
  private finalize(entry: MirrorEntry, deleteMirror: boolean): Promise<void> {
    if (entry.finalizePromise) return entry.finalizePromise;
    const promise = this.doFinalize(entry, deleteMirror);
    entry.finalizePromise = promise;
    return promise;
  }

  private async doFinalize(entry: MirrorEntry, deleteMirror: boolean): Promise<void> {
    this.stopEntry(entry);

    const file = this.app.vault.getAbstractFileByPath(entry.mirrorPath);
    let writeOk = true;
    if (file instanceof TFile) {
      try {
        // Closing a tab saves the editor too, possibly after the first read.
        // Repeat until the mirror about to be deleted is what was written.
        let mirror: string;
        do {
          await this.writeBack(entry, file);
          mirror = await this.app.vault.read(file);
        } while (normalizeLineEndings(mirror) !== normalizeLineEndings(entry.syncedContent));
      } catch (e) {
        writeOk = false;
        new Notice(`Failed to save external file on close (keeping mirror): ${errMsg(e)}`);
      }
    }

    if (writeOk) {
      this.byMirror.delete(entry.mirrorPath);
      this.byOriginal.delete(entry.originalPath);
      // A note the user moved out of the mirror folder is theirs to keep.
      if (deleteMirror && file instanceof TFile && file.path.startsWith(MIRROR_DIR + "/")) {
        try {
          await this.app.vault.delete(file);
        } catch {
          /* ignore */
        }
      }
    } else {
      entry.finalizePromise = null;
      this.startOriginalWatch(entry);
      if (!entry.originalDirWatcher) {
        console.error(
          `External Markdown Viewer: could not re-arm watcher for ${entry.originalPath}; pending edits will only be retried on next Obsidian restart`
        );
      }
    }
    await this.persistMap();
  }

  private stopEntry(entry: MirrorEntry): void {
    if (entry.writeBackTimer !== null) window.clearTimeout(entry.writeBackTimer);
    if (entry.reloadTimer !== null) window.clearTimeout(entry.reloadTimer);
    entry.writeBackTimer = null;
    entry.reloadTimer = null;
    try {
      entry.originalDirWatcher?.close();
    } catch {
      /* ignore */
    }
    entry.originalDirWatcher = null;
  }

  private computeMirrorPath(originalPath: string): string {
    const norm = originalPath.replace(/\\/g, "/");
    const base = path.basename(norm);
    const ext = path.extname(base).toLowerCase();
    const stem = ext ? base.slice(0, -ext.length) : base;
    const safeStem = stem.replace(/[^A-Za-z0-9 ._-]/g, "_").slice(0, 60) || "file";
    const hash = createHash("sha256").update(norm).digest("hex").slice(0, 16);
    let mirrorPath = `${MIRROR_DIR}/${hash}-${safeStem}.md`;
    // Never share a mirror with another original.
    for (let i = 1; this.byMirror.has(mirrorPath); i++) {
      mirrorPath = `${MIRROR_DIR}/${hash}-${safeStem}-${i}.md`;
    }
    return mirrorPath;
  }

  private async keepAside(mirrorPath: string): Promise<void> {
    const name = mirrorPath.slice(mirrorPath.lastIndexOf("/") + 1);
    const kept = `${MIRROR_DIR}/unsaved-${Date.now()}-${name}`;
    const file = this.app.vault.getAbstractFileByPath(mirrorPath);
    if (file instanceof TFile) await this.app.vault.rename(file, kept);
    else await this.adapter.rename(mirrorPath, kept);
    new Notice(`Edits that may not have been saved back were kept in ${kept}`, 0);
  }

  // Line-ending-insensitive content fingerprint, persisted in the mirror map
  // so crash recovery can tell a dirty mirror from a clean one.
  private hashContent(s: string): string {
    return createHash("sha256").update(normalizeLineEndings(s)).digest("hex");
  }

  private async ensureDir(): Promise<void> {
    if (!(await this.adapter.exists(MIRROR_DIR))) {
      try {
        await this.app.vault.createFolder(MIRROR_DIR);
      } catch {
        /* already exists / race */
      }
    }
  }

  private async persistMap(): Promise<void> {
    try {
      await this.ensureDir();
      const obj: Record<string, unknown> = { ...this.foreign };
      for (const [mirror, entry] of this.byMirror) {
        obj[mirror] = {
          original: entry.originalPath,
          hash: this.hashContent(entry.syncedContent),
          device: this.device,
        };
      }
      await this.adapter.write(MAP_FILE, JSON.stringify(obj));
    } catch {
      /* best-effort */
    }
  }

  private async recoverOrphans(): Promise<void> {
    let map: Record<string, unknown> = {};
    try {
      if (await this.adapter.exists(MAP_FILE)) {
        const parsed: unknown = JSON.parse(await this.adapter.read(MAP_FILE));
        if (parsed && typeof parsed === "object") map = parsed as Record<string, unknown>;
      }
    } catch {
      map = {};
    }

    // Mirrors whose content is known to exist elsewhere, so they can be deleted.
    const safe = new Set<string>();

    for (const [mirrorPath, raw] of Object.entries(map)) {
      // The map is vault data: it may only name files in the mirror folder.
      if (!isMirrorPath(mirrorPath)) continue;
      try {
        const rec = (raw && typeof raw === "object" ? raw : {}) as {
          original?: unknown;
          hash?: unknown;
          device?: unknown;
        };
        const syncedHash = typeof rec.hash === "string" ? rec.hash : null;
        if (rec.device !== this.device) {
          if (!(await this.adapter.exists(mirrorPath))) continue;
          const content = await this.adapter.read(mirrorPath);
          const synced = syncedHash !== null && this.hashContent(content) === syncedHash;
          if (typeof rec.device === "string") {
            // Another device's mirror (synced vault): leave it and its file alone.
            this.foreign[mirrorPath] = raw;
            if (!synced) {
              new Notice(`Edits from another device may not be saved to their file. They are in ${mirrorPath}`, 0);
            }
          } else if (synced) {
            safe.add(mirrorPath);
          }
          // Unsynced with no device recorded: kept aside below.
          continue;
        }
        // Only ever write to a Markdown file that may be opened from a link.
        const originalPath =
          typeof rec.original === "string" ? resolveSafePath(rec.original, homeDir()) : null;
        if (!originalPath || !(await this.adapter.exists(mirrorPath))) continue;

        const mirrorContent = await this.adapter.read(mirrorPath);
        // Mirror was fully synced when we last persisted: nothing to restore.
        if (syncedHash !== null && this.hashContent(mirrorContent) === syncedHash) {
          safe.add(mirrorPath);
          continue;
        }

        // Only a missing original may be recreated. Any other read error
        // lands in the catch below, and the mirror is kept.
        let originalRaw: Buffer | null = null;
        try {
          originalRaw = await fs.promises.readFile(originalPath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        const originalContent = originalRaw === null ? null : originalRaw.toString("utf-8");
        const readable = originalRaw === null || decodeUtf8(originalRaw) !== null;
        if (
          readable &&
          originalContent !== null &&
          normalizeLineEndings(originalContent) === normalizeLineEndings(mirrorContent)
        ) {
          safe.add(mirrorPath);
          continue;
        }
        if (
          originalContent !== null &&
          (!readable || syncedHash === null || this.hashContent(originalContent) !== syncedHash)
        ) {
          // Both the mirror and the original diverged since the last sync
          // (e.g. the original was edited elsewhere while Obsidian was
          // closed), or an old-format map can't tell: don't clobber — save
          // the mirror content alongside.
          const conflictPath = `${originalPath}.recovered-${Date.now()}.md`;
          try {
            await fs.promises.writeFile(conflictPath, mirrorContent, "utf-8");
            safe.add(mirrorPath);
            new Notice(
              `${path.basename(originalPath)} changed while Obsidian was closed; unsaved edits recovered to ${path.basename(conflictPath)}`
            );
          } catch {
            /* best effort */
          }
          continue;
        }
        try {
          await fs.promises.writeFile(
            originalPath,
            matchLineEndings(mirrorContent, originalContent ?? ""),
            "utf-8"
          );
          safe.add(mirrorPath);
        } catch {
          /* original may be gone/unwritable: the mirror is kept below */
        }
      } catch {
        /* ignore */
      }
    }

    try {
      if (await this.adapter.exists(MIRROR_DIR)) {
        const listing = await this.adapter.list(MIRROR_DIR);
        for (const f of listing.files) {
          const name = f.slice(f.lastIndexOf("/") + 1);
          if (name === ".mirror-map.json" || name.startsWith("unsaved-") || f in this.foreign) continue;
          try {
            if (safe.has(f)) {
              await this.adapter.remove(f);
            } else {
              // May hold the only copy of some edits (write-back failed, or
              // the map is missing or damaged): keep it under a new name that
              // reopening the same file won't overwrite.
              await this.keepAside(f);
            }
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }

    try {
      if (Object.keys(this.foreign).length > 0) {
        await this.adapter.write(MAP_FILE, JSON.stringify(this.foreign));
      } else if (await this.adapter.exists(MAP_FILE)) {
        await this.adapter.remove(MAP_FILE);
      }
    } catch {
      /* ignore */
    }
  }
}
