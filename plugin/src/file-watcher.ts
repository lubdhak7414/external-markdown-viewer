import { Notice } from "obsidian";
import type ExternalMarkdownViewer from "./main";
import { ExternalFileView, VIEW_TYPE_EXTERNAL } from "./external-file-view";
import fs from "fs";
import path from "path";

interface WatchEntry {
  directory: string;
  watcher: fs.FSWatcher;
}

export class FileWatcherManager {
  private plugin: ExternalMarkdownViewer;
  private watchers: WatchEntry[] = [];
  private generation = 0;
  private debounceTimers = new Map<string, NodeJS.Timeout>();

  constructor(plugin: ExternalMarkdownViewer) {
    this.plugin = plugin;
  }

  async startAll(): Promise<void> {
    this.generation++;
    const currentGen = this.generation;
    this.stopAll();

    const promises = this.plugin.settings.watchedDirectories.map((dir) =>
      this.startWatching(dir, currentGen)
    );
    const results = await Promise.allSettled(promises);
    for (const result of results) {
      if (result.status === "rejected") {
        console.error("External Markdown Viewer: File watcher failed to start", result.reason);
      }
    }
  }

  stopAll(): void {
    for (const entry of this.watchers) {
      try {
        entry.watcher.close();
      } catch (e) {
        console.error("Failed to close file watcher:", e);
      }
    }
    this.watchers = [];
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  private refreshViewForFile(fullPath: string): void {
    const normalizedTarget = fullPath.replace(/\\/g, "/");
    this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_EXTERNAL).forEach((leaf) => {
      const view = leaf.view;
      if (view instanceof ExternalFileView) {
        const current = view.getCurrentFilePath();
        if (current && current.replace(/\\/g, "/") === normalizedTarget) {
          view.reloadFromDisk();
        }
      }
    });
  }

  private async startWatching(directory: string, gen: number): Promise<void> {
    try {
      if (!fs.existsSync(directory)) {
        console.warn(`External Markdown Viewer: Watched directory not found: ${directory}`);
        new Notice(`Watched directory not found: ${directory}. Update your settings.`);
        return;
      }

      if (!fs.statSync(directory).isDirectory()) {
        console.warn(`External Markdown Viewer: Watched path is not a directory: ${directory}`);
        new Notice(`Watched path is not a directory: ${directory}. Update your settings.`);
        return;
      }

      const watcher = fs.watch(directory, (eventType: string, filename: string | null) => {
        try {
          if (!filename) return;

          const lower = filename.toLowerCase();
          if (!lower.endsWith(".md") && !lower.endsWith(".markdown")) return;

          const fullPath = path.join(directory, filename);

          if (eventType === "change") {
            const key = `change:${fullPath}`;
            if (this.debounceTimers.has(key)) {
              clearTimeout(this.debounceTimers.get(key)!);
            }
            this.debounceTimers.set(key, setTimeout(async () => {
              this.debounceTimers.delete(key);
              // Saving an open file from Obsidian is not an external change.
              if (await this.plugin.mirrorManager?.isOwnContent(fullPath)) return;
              new Notice(`File changed externally: ${fullPath}`);
              this.refreshViewForFile(fullPath);
            }, 200));
            return;
          }

          if (eventType === "rename") {
            const key = `rename:${fullPath}`;
            if (this.debounceTimers.has(key)) {
              clearTimeout(this.debounceTimers.get(key)!);
            }
            this.debounceTimers.set(key, setTimeout(() => {
              this.debounceTimers.delete(key);
              try {
                if (fs.existsSync(fullPath)) {
                  new Notice(`New markdown file detected: ${fullPath}`);
                  this.refreshViewForFile(fullPath);
                }
              } catch (statError) {
                console.error(`External Markdown Viewer: Error checking detected file: ${fullPath}`, statError);
              }
            }, 200));
          }
        } catch (err) {
          console.error("File watcher error:", err);
        }
      });
      watcher.on("error", (err) => {
        console.error(`File watcher error on ${directory}:`, err);
        new Notice(`Watcher error on ${directory}: ${err instanceof Error ? err.message : String(err)}. Attempting to restart.`);
        // The watcher is dead once it errors; drop it and try to re-attach so
        // a transient error (e.g. a network mount blip) doesn't permanently
        // stop watching this directory. startWatching() re-checks that the
        // directory still exists first, so a genuinely-gone directory won't
        // loop — it bails out with a notice instead of re-watching.
        this.watchers = this.watchers.filter((entry) => entry.watcher !== watcher);
        try {
          watcher.close();
        } catch {
          /* already closed */
        }
        if (gen === this.generation) {
          this.startWatching(directory, gen);
        }
      });

      if (gen === this.generation) {
        this.watchers.push({ directory, watcher });
      } else {
        watcher.close();
      }
    } catch (e) {
      console.error(`External Markdown Viewer: Failed to watch directory ${directory}`, e);
      new Notice(`Failed to watch directory ${directory}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
