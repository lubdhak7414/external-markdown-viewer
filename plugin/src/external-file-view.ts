import { ItemView, WorkspaceLeaf, Notice, MarkdownRenderer } from "obsidian";
import type ExternalMarkdownViewer from "./main";
import fs from "fs";
import path from "path";

export const VIEW_TYPE_EXTERNAL = "external-markdown-viewer-view";

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;

export class ExternalFileView extends ItemView {
  plugin: ExternalMarkdownViewer;
  private currentFilePath: string | null = null;
  private currentContent: string = "";
  private editorEl: HTMLElement;
  private headerEl: HTMLElement;
  private editMode: boolean = false;
  private textAreaEl: HTMLTextAreaElement | null = null;
  private hasUnsavedChanges: boolean = false;

  constructor(leaf: WorkspaceLeaf, plugin: ExternalMarkdownViewer) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_EXTERNAL;
  }

  getDisplayText(): string {
    if (this.currentFilePath) {
      const segments = this.currentFilePath.replace(/\\/g, "/").split("/");
      return segments[segments.length - 1] || "External File";
    }
    return "External File";
  }

  getIcon(): string {
    return "folder-open";
  }

  async onOpen() {
    this.containerEl.addClass("external-markdown-viewer-view");
    this.containerEl.empty();

    this.headerEl = this.containerEl.createDiv("view-header");
    this.headerEl.createDiv({ cls: "file-path", text: "No file open" });

    this.editorEl = this.containerEl.createDiv("view-content");

    const emptyState = this.editorEl.createDiv("empty-state");
    emptyState.createEl("h3", { text: "External Markdown Viewer" });
    emptyState.createEl("p", { text: "Open an external .md file using the command palette or ribbon icon." });

    const openBtn = emptyState.createEl("button", { text: "Open File", cls: "mod-cta" });
    openBtn.addEventListener("click", () => {
      this.plugin.openExternalFilePicker();
    });

    const dropZone = this.editorEl.createDiv("drop-zone");
    dropZone.createEl("p", { text: "Or drag and drop a .md file here" });

    this.registerDomEvent(dropZone, "dragover", (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "copy";
      }
      dropZone.style.borderColor = "var(--interactive-accent)";
    });

    this.registerDomEvent(dropZone, "dragleave", () => {
      dropZone.style.borderColor = "";
    });

    this.registerDomEvent(dropZone, "drop", async (e: DragEvent) => {
      e.preventDefault();
      dropZone.style.borderColor = "";

      if (e.dataTransfer?.files.length) {
        const file = e.dataTransfer.files[0];
        const lower = file.name.toLowerCase();
        if (!lower.endsWith(".md") && !lower.endsWith(".markdown")) {
          new Notice("Please drop a .md file");
          return;
        }
        // Electron 30+ removed File.path; prefer webUtils.getPathForFile and
        // fall back to the legacy property for older Electron builds.
        let droppedPath: string | null = null;
        try {
          const { webUtils } = await import("electron");
          droppedPath = webUtils.getPathForFile(file) || null;
        } catch {
          droppedPath = null;
        }
        if (!droppedPath) {
          droppedPath = (file as { path?: string }).path ?? null;
        }
        if (!droppedPath) {
          new Notice("Cannot access file path from this source");
          return;
        }
        if (this.editMode && this.hasUnsavedChanges) {
          const saved = await this.saveCurrentFile();
          if (!saved) {
            new Notice(`Failed to save unsaved changes: ${path.basename(this.currentFilePath ?? "")}`);
            return;
          }
        }
        if (this.plugin.isPathInVault(droppedPath)) {
          await this.plugin.openExternalFile(droppedPath);
        } else {
          await this.loadExternalFile(droppedPath);
        }
      }
    });
  }

  async onClose() {
    if (this.editMode && this.hasUnsavedChanges) {
      const saved = await this.saveCurrentFile();
      if (!saved) {
        // The view is about to be torn down either way (Obsidian doesn't let
        // onClose veto the close), so the in-memory edits below are lost
        // regardless. Write them to a sidecar file so a failed save doesn't
        // silently destroy the user's edits.
        const backupPath = await this.writeRecoveryBackup();
        new Notice(
          backupPath
            ? `Failed to save unsaved changes before closing; recovered to ${path.basename(backupPath)}`
            : `Failed to save unsaved changes before closing: ${path.basename(this.currentFilePath ?? "")}`
        );
      }
    }
    this.editorEl.empty();
    this.currentFilePath = null;
    this.currentContent = "";
    this.textAreaEl = null;
    this.hasUnsavedChanges = false;
    this.containerEl.removeClass("external-markdown-viewer-view");
  }

  async loadExternalFile(filePath: string): Promise<void> {
    if (this.editMode && this.hasUnsavedChanges) {
      const saved = await this.saveCurrentFile();
      if (!saved) {
        new Notice(`Failed to save unsaved changes: ${path.basename(this.currentFilePath ?? "")}`);
        return;
      }
    }
    const resolvedPath = path.resolve(filePath);

    try {
      const stat = await fs.promises.stat(resolvedPath);
      if (stat.isDirectory()) {
        new Notice("Please select a file, not a directory");
        return;
      }
      if (stat.size > MAX_FILE_SIZE_BYTES) {
        new Notice(`File too large to open (max 25 MB): ${path.basename(resolvedPath)}`);
        return;
      }
    } catch {
      new Notice(`File not found: ${resolvedPath}`);
      return;
    }

    let content: string;
    try {
      content = await fs.promises.readFile(resolvedPath, "utf-8");
    } catch (e) {
      new Notice(`Failed to read file: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.currentFilePath = resolvedPath;
    this.currentContent = content;
    this.editMode = false;
    await this.displayContent(this.currentContent);
    this.updateHeader();

    new Notice(`Opened external file: ${path.basename(this.currentFilePath)}`);
  }

  async toggleEditMode(): Promise<void> {
    if (!this.currentFilePath) {
      new Notice("No file open");
      return;
    }
    if (this.editMode) {
      if (this.hasUnsavedChanges) {
        const saved = await this.saveCurrentFile();
        if (!saved) {
          new Notice(`Failed to save changes: ${path.basename(this.currentFilePath)}`);
          return;
        }
      }
      this.editMode = false;
      await this.displayContent(this.currentContent);
    } else {
      this.editMode = true;
      await this.showTextEditor();
    }
    this.updateHeader();
  }

  async reloadFromDisk(): Promise<void> {
    if (!this.currentFilePath) {
      return;
    }
    if (this.editMode && this.hasUnsavedChanges) {
      new Notice(`File changed on disk; reload skipped due to unsaved edits: ${path.basename(this.currentFilePath)}`);
      return;
    }
    try {
      this.currentContent = await fs.promises.readFile(this.currentFilePath, "utf-8");
    } catch (e) {
      new Notice(`Failed to reload file: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.editMode = false;
    await this.displayContent(this.currentContent);
    this.updateHeader();
  }

  private async showTextEditor(): Promise<void> {
    this.editorEl.empty();
    this.textAreaEl = this.editorEl.createEl("textarea", {
      attr: {
        style: "width: 100%; height: 100%; resize: none; border: none; padding: 12px; font-family: var(--font-monospace); font-size: var(--font-small); line-height: 1.5; background: var(--background-primary); color: var(--text-normal); outline: none;",
      },
    });
    this.textAreaEl.value = this.currentContent;

    const saveBtn = this.editorEl.createEl("button", {
      text: "Save",
      cls: "mod-cta",
    });
    saveBtn.style.position = "fixed";
    saveBtn.style.bottom = "16px";
    saveBtn.style.right = "16px";
    saveBtn.style.zIndex = "100";

    this.textAreaEl.addEventListener("input", () => {
      this.hasUnsavedChanges = true;
    });

    saveBtn.addEventListener("click", async () => {
      if (this.textAreaEl && this.currentFilePath) {
        const newContent = this.textAreaEl.value;
        try {
          await fs.promises.writeFile(this.currentFilePath, newContent, "utf-8");
          this.currentContent = newContent;
          this.hasUnsavedChanges = false;
          new Notice(`Saved: ${path.basename(this.currentFilePath)}`);
        } catch (e) {
          new Notice(`Failed to save file: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
  }

  private updateHeader(): void {
    this.headerEl.empty();
    const pathEl = this.headerEl.createDiv("file-path");
    pathEl.setText(this.currentFilePath || "No file open");

    if (this.plugin.settings.showExternalBadge && this.currentFilePath) {
      const badge = this.headerEl.createSpan("external-badge");
      badge.setText("EXTERNAL");
    }

    const modeLabel = this.headerEl.createSpan({ cls: "vault-badge" });
    if (this.editMode) {
      modeLabel.setText("EDITING");
      modeLabel.style.background = "var(--color-green)";
    } else {
      modeLabel.setText("PREVIEW");
      modeLabel.style.background = "var(--text-muted)";
    }
    modeLabel.style.marginLeft = "6px";

    if (this.currentFilePath) {
      const actions = this.headerEl.createDiv("view-header-actions");
      actions.style.marginLeft = "auto";
      actions.style.display = "flex";
      actions.style.gap = "6px";

      const editBtn = actions.createEl("button", {
        text: this.editMode ? "Preview" : "Edit",
      });
      editBtn.addEventListener("click", () => {
        this.toggleEditMode();
      });

      const importBtn = actions.createEl("button", { text: "Import to Vault" });
      importBtn.addEventListener("click", () => {
        if (this.currentFilePath) {
          this.plugin.importToVault(this.currentFilePath);
        }
      });
    }
  }

  private async displayContent(content: string): Promise<void> {
    this.editorEl.empty();
    this.textAreaEl = null;

    const contentEl = this.editorEl.createDiv("markdown-rendered");
    try {
      await MarkdownRenderer.render(
        this.app,
        content,
        contentEl,
        (this.currentFilePath || "").replace(/\\/g, "/"),
        this
      );
    } catch (e) {
      new Notice(`Failed to render markdown: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
  }

  async saveCurrentFile(): Promise<boolean> {
    if (!this.currentFilePath || !this.textAreaEl) return false;
    const newContent = this.textAreaEl.value;
    try {
      await fs.promises.writeFile(this.currentFilePath, newContent, "utf-8");
      this.currentContent = newContent;
      this.hasUnsavedChanges = false;
      return true;
    } catch (e) {
      console.error(
        "External Markdown Viewer: Failed to save file",
        e instanceof Error ? e.message : String(e)
      );
      return false;
    }
  }

  private async writeRecoveryBackup(): Promise<string | null> {
    if (!this.currentFilePath || !this.textAreaEl) return null;
    const backupPath = `${this.currentFilePath}.unsaved-${Date.now()}.bak`;
    try {
      await fs.promises.writeFile(backupPath, this.textAreaEl.value, "utf-8");
      return backupPath;
    } catch (e) {
      console.error(
        "External Markdown Viewer: Failed to write recovery backup",
        e instanceof Error ? e.message : String(e)
      );
      return null;
    }
  }

  getCurrentFilePath(): string | null {
    return this.currentFilePath;
  }

  isInEditMode(): boolean {
    return this.editMode;
  }
}
