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
  private debounceTimers = new Map<string, NodeJS.Timeout>();

  constructor(plugin: ExternalMarkdownViewer) {
    this.plugin = plugin;
  }

  async startAll(): Promise<void> {
    this.stopAll();
    for (const dir of this.plugin.settings.watchedDirectories) {
      await this.startWatching(dir);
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

  private async startWatching(directory: string): Promise<void> {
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
            this.debounceTimers.set(key, setTimeout(() => {
              this.debounceTimers.delete(key);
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
        new Notice(`Watcher error on ${directory}: ${err instanceof Error ? err.message : String(err)}. Update your settings.`);
      });

      this.watchers.push({ directory, watcher });
    } catch (e) {
      console.error(`External Markdown Viewer: Failed to watch directory ${directory}`, e);
      new Notice(`Failed to watch directory ${directory}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
