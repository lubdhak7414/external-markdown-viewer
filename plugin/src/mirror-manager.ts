import { Notice, TFile, MarkdownView, WorkspaceLeaf } from "obsidian";
import type ExternalMarkdownViewer from "./main";
import fs from "fs";
import path from "path";

const MIRROR_DIR = "_external-mirror";
const MAP_FILE = `${MIRROR_DIR}/.mirror-map.json`;
const WRITE_BACK_DEBOUNCE_MS = 400;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// vault.read() always normalizes line endings to "\n"; a raw fs read of the
// original file preserves whatever the file actually uses (e.g. "\r\n" on
// Windows-authored files). Comparisons between the two must normalize both
// sides first, or every external edit looks like a conflict.
function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

interface MirrorEntry {
  originalPath: string;
  mirrorPath: string;
  syncedContent: string;
  originalDirWatcher: fs.FSWatcher | null;
  writeBackTimer: number | null;
  opened: boolean;
  finalizePromise: Promise<void> | null;
}

export class MirrorManager {
  private plugin: ExternalMarkdownViewer;
  private byMirror = new Map<string, MirrorEntry>();
  private byOriginal = new Map<string, string>();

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
    await this.recoverOrphans();
    this.plugin.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) this.onVaultModify(file);
      })
    );
    this.plugin.registerEvent(
      this.app.workspace.on("layout-change", () => this.onLayoutChange())
    );
  }

  async onunload(): Promise<void> {
    for (const entry of [...this.byMirror.values()]) {
      await this.finalize(entry, true);
    }
  }

  getOriginalForActiveFile(): string | null {
    const active = this.app.workspace.getActiveFile();
    if (!active) return null;
    const entry = this.byMirror.get(active.path);
    return entry ? entry.originalPath : null;
  }

  async openExternal(originalPath: string): Promise<void> {
    const existingMirror = this.byOriginal.get(originalPath);
    if (existingMirror) {
      const existing = this.app.vault.getAbstractFileByPath(existingMirror);
      if (existing instanceof TFile) {
        await this.revealOrOpen(existing);
        return;
      }
      const staleEntry = this.byMirror.get(existingMirror);
      if (staleEntry?.originalDirWatcher) {
        try {
          staleEntry.originalDirWatcher.close();
        } catch {
          /* ignore */
        }
      }
      this.byOriginal.delete(originalPath);
      this.byMirror.delete(existingMirror);
    }

    let content: string;
    try {
      content = await fs.promises.readFile(originalPath, "utf-8");
    } catch (e) {
      new Notice(`Failed to read external file: ${errMsg(e)}`);
      return;
    }

    await this.ensureDir();
    const mirrorPath = this.computeMirrorPath(originalPath);

    let file = this.app.vault.getAbstractFileByPath(mirrorPath);
    if (file instanceof TFile) {
      // Pre-existing mirror file (e.g. left over from a prior session): sync
      // it to the current on-disk content.
      await this.app.vault.modify(file, content);
    } else {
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
      opened: false,
      finalizePromise: null,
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
        const content = await this.app.vault.read(file);
        if (normalizeLineEndings(content) === normalizeLineEndings(entry.syncedContent)) return;
        // Set syncedContent BEFORE writing back to prevent the resulting
        // fs.watch event from treating our own write as an external change.
        entry.syncedContent = content;
        await fs.promises.writeFile(entry.originalPath, content, "utf-8");
      } catch (e) {
        new Notice(`Failed to save external file: ${errMsg(e)}`);
      }
    }, WRITE_BACK_DEBOUNCE_MS);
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

  private async onOriginalChanged(entry: MirrorEntry): Promise<void> {
    let originalContent: string;
    try {
      originalContent = await fs.promises.readFile(entry.originalPath, "utf-8");
    } catch {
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
      entry.syncedContent = originalContent;
      await this.app.vault.modify(file, originalContent);
      new Notice(`Reloaded external changes: ${path.basename(entry.originalPath)}`);
    } else {
      new Notice(
        `External file changed on disk; your editor copy is kept (save to overwrite): ${path.basename(entry.originalPath)}`
      );
    }
  }

  private onLayoutChange(): void {
    const open = new Set<string>();
    this.app.workspace.getLeavesOfType("markdown").forEach((leaf: WorkspaceLeaf) => {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file) {
        open.add(view.file.path);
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
    if (entry.writeBackTimer !== null) {
      window.clearTimeout(entry.writeBackTimer);
      entry.writeBackTimer = null;
    }
    if (entry.originalDirWatcher) {
      try {
        entry.originalDirWatcher.close();
      } catch {
        /* ignore */
      }
      entry.originalDirWatcher = null;
    }

    const file = this.app.vault.getAbstractFileByPath(entry.mirrorPath);
    let writeOk = true;
    if (file instanceof TFile) {
      try {
        const content = await this.app.vault.read(file);
        if (normalizeLineEndings(content) !== normalizeLineEndings(entry.syncedContent)) {
          await fs.promises.writeFile(entry.originalPath, content, "utf-8");
          entry.syncedContent = content;
        }
      } catch (e) {
        writeOk = false;
        new Notice(`Failed to save external file on close (keeping mirror): ${errMsg(e)}`);
      }
    }

    if (writeOk) {
      this.byMirror.delete(entry.mirrorPath);
      this.byOriginal.delete(entry.originalPath);
      if (deleteMirror && file instanceof TFile) {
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

  private computeMirrorPath(originalPath: string): string {
    const norm = originalPath.replace(/\\/g, "/");
    const base = path.basename(norm);
    const ext = path.extname(base).toLowerCase();
    const stem = ext ? base.slice(0, -ext.length) : base;
    const safeStem = stem.replace(/[^A-Za-z0-9 ._-]/g, "_").slice(0, 60) || "file";
    return `${MIRROR_DIR}/${this.hash(norm)}-${safeStem}.md`;
  }

  private hash(s: string): string {
    let h = 5381;
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    }
    return h.toString(36);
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
      const obj: Record<string, string> = {};
      for (const [mirror, entry] of this.byMirror) {
        obj[mirror] = entry.originalPath;
      }
      await this.adapter.write(MAP_FILE, JSON.stringify(obj));
    } catch {
      /* best-effort */
    }
  }

  private async recoverOrphans(): Promise<void> {
    let map: Record<string, string> = {};
    try {
      if (await this.adapter.exists(MAP_FILE)) {
        const parsed = JSON.parse(await this.adapter.read(MAP_FILE));
        if (parsed && typeof parsed === "object") map = parsed;
      }
    } catch {
      map = {};
    }

    for (const [mirrorPath, originalPath] of Object.entries(map)) {
      try {
        if (typeof originalPath === "string" && (await this.adapter.exists(mirrorPath))) {
          const content = await this.adapter.read(mirrorPath);
          try {
            await fs.promises.writeFile(originalPath, content, "utf-8");
          } catch {
            /* original may be gone/unwritable */
          }
        }
      } catch {
        /* ignore */
      }
    }

    try {
      if (await this.adapter.exists(MIRROR_DIR)) {
        const listing = await this.adapter.list(MIRROR_DIR);
        for (const f of listing.files) {
          if (f.endsWith(".mirror-map.json")) continue;
          try {
            await this.adapter.remove(f);
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }

    try {
      if (await this.adapter.exists(MAP_FILE)) {
        await this.adapter.remove(MAP_FILE);
      }
    } catch {
      /* ignore */
    }
  }
}
