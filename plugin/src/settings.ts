import { App, PluginSettingTab, Setting, Notice, TextComponent } from "obsidian";
import type ExternalMarkdownViewer from "./main";
import fs from "fs";

export interface ExternalMarkdownViewerSettings {
  watchedDirectories: string[];
  showExternalBadge: boolean;
  confirmBeforeOpen: boolean;
}

export const DEFAULT_SETTINGS: ExternalMarkdownViewerSettings = {
  watchedDirectories: [],
  showExternalBadge: true,
  confirmBeforeOpen: false,
};

export class ExternalMarkdownViewerSettingTab extends PluginSettingTab {
  plugin: ExternalMarkdownViewer;

  constructor(app: App, plugin: ExternalMarkdownViewer) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "External Markdown Viewer Settings" });

    new Setting(containerEl)
      .setName("Show external badge")
      .setDesc("Show a 'EXTERNAL' badge on external files in the editor header")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showExternalBadge)
          .onChange(async (value) => {
            this.plugin.settings.showExternalBadge = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Confirm before opening")
      .setDesc("Show a confirmation dialog before opening files from outside the vault")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.confirmBeforeOpen)
          .onChange(async (value) => {
            this.plugin.settings.confirmBeforeOpen = value;
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("h3", { text: "Watched Directories" });

    const directoryList = containerEl.createDiv("watched-directories-container");
    this.renderDirectoryList(directoryList);

    let dirInput: TextComponent | null = null;
    new Setting(containerEl).setName("Add directory").setDesc("Path to a directory to watch").addText((text) => {
      dirInput = text;
      text.setPlaceholder("/path/to/directory").inputEl.style.width = "100%";
      text.inputEl.addEventListener("keydown", async (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          await this.addDirectory(text.getValue().trim());
        }
      });
    }).addButton((btn) => {
      btn.setButtonText("Add").onClick(async () => {
        if (dirInput) {
          await this.addDirectory(dirInput.getValue().trim());
        }
      });
    });
  }

  private async addDirectory(dirPath: string): Promise<void> {
    if (!dirPath) return;
    // Normalize backslashes and strip trailing separators so "/a/b" and "/a/b/"
    // and "C:\a\b" all resolve to the same canonical form.
    let normalized = dirPath.replace(/\\/g, "/").replace(/[/]+$/, "") || "/";
    // A bare drive letter ("C:") is a drive-RELATIVE path on Windows (the
    // process CWD on that drive), not the drive root — keep the slash.
    if (/^[a-zA-Z]:$/.test(normalized)) {
      normalized += "/";
    }

    if (this.plugin.settings.watchedDirectories.includes(normalized)) {
      return;
    }

    try {
      if (!fs.existsSync(normalized)) {
        new Notice(`Directory does not exist: ${normalized}`);
        return;
      }
      if (!fs.statSync(normalized).isDirectory()) {
        new Notice(`Path is not a directory: ${normalized}`);
        return;
      }
    } catch {
      new Notice(`Cannot access path: ${normalized}`);
      return;
    }

    this.plugin.settings.watchedDirectories.push(normalized);
    await this.plugin.saveSettings();
    await this.plugin.fileWatcherManager.startAll();
    this.display();
  }

  renderDirectoryList(containerEl: HTMLElement): void {
    const dirs = this.plugin.settings.watchedDirectories;
    if (!Array.isArray(dirs) || dirs.length === 0) {
      containerEl.createEl("p", {
        text: "No directories configured",
        cls: "setting-item-description",
      });
      return;
    }

    const list = containerEl.createEl("ul", { cls: "external-markdown-viewer-directory-list" });

    for (const dir of dirs) {
      const item = list.createEl("li", { cls: "external-markdown-viewer-directory-item" });
      item.createSpan({ text: dir });

      const removeBtn = item.createEl("button", {
        text: "Remove",
        cls: "mod-warning",
      });
      removeBtn.addEventListener("click", async () => {
        const idx = this.plugin.settings.watchedDirectories.indexOf(dir);
        if (idx !== -1) {
          this.plugin.settings.watchedDirectories.splice(idx, 1);
          await this.plugin.saveSettings();
          await this.plugin.fileWatcherManager.startAll();
          this.display();
        }
      });
    }
  }
}
