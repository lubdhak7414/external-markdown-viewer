import { Notice } from "obsidian";
import type ExternalMarkdownViewer from "./main";
import path from "path";
import fs from "fs";

const CONFIRM_TIMEOUT_MS = 30000;

const SENSITIVE_DOTFILE_PATTERNS = [
  /\/\.ssh\//i,
  /\/\.gnupg\//i,
  /\/\.aws\//i,
  /\/\.config\//i,
];

const SENSITIVE_SYSTEM_PATTERNS = [
  /^\/etc\//i,
  /^\/dev\//i,
  /^\/proc\//i,
  /^\/sys\//i,
  /^\/boot\//i,
  /^\/root\//i,
  /^\/var\//i,
  /^\/system\//i,
  /^\/private\//i,
  /^[a-z]:\/windows\//i,
  /^[a-z]:\/program files( \(x86\))?\//i,
];

function isPathSafe(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const extension = path.extname(normalized).toLowerCase();
  if (extension !== ".md" && extension !== ".markdown") {
    return false;
  }
  for (const pattern of SENSITIVE_DOTFILE_PATTERNS) {
    if (pattern.test(normalized)) {
      return false;
    }
  }
  for (const pattern of SENSITIVE_SYSTEM_PATTERNS) {
    if (pattern.test(normalized)) {
      return false;
    }
  }
  return true;
}

export function registerProtocolHandler(plugin: ExternalMarkdownViewer): void {
  plugin.registerObsidianProtocolHandler("external-open", async (params) => {
    const rawFileParam = params.file;

    if (!rawFileParam) {
      new Notice("No file path provided in protocol URL");
      return;
    }

    const filePath = Array.isArray(rawFileParam) ? rawFileParam[0] : rawFileParam;

    try {
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(filePath);
      } catch {
        new Notice("Invalid percent-encoding in file path");
        return;
      }

      const resolvedPath = path.resolve(decodedPath);

      if (!isPathSafe(resolvedPath)) {
        new Notice(`Access denied: ${resolvedPath}`);
        return;
      }

      if (!fs.existsSync(resolvedPath)) {
        new Notice(`File not found: ${resolvedPath}`);
        return;
      }

      if (plugin.settings.confirmBeforeOpen) {
        const confirmed = await new Promise<boolean>((resolve) => {
          const notice = new Notice(`Open external file: ${resolvedPath}`, 0);
          const noticeEl = notice.noticeEl;
          const confirmBtn = noticeEl.createEl("button", {
            text: "Open",
            cls: "mod-cta",
          });
          const cancelBtn = noticeEl.createEl("button", { text: "Cancel" });

          confirmBtn.setAttr("type", "button");
          cancelBtn.setAttr("type", "button");

          const cleanup = () => {
            notice.noticeEl.remove();
          };

          const dismiss = (result: boolean) => {
            clearTimeout(timeoutId);
            notice.hide();
            cleanup();
            resolve(result);
          };

          const timeoutId = setTimeout(() => {
            new Notice(`Open cancelled (no response): ${resolvedPath}`);
            dismiss(false);
          }, CONFIRM_TIMEOUT_MS);

          confirmBtn.addEventListener("click", () => dismiss(true));
          cancelBtn.addEventListener("click", () => dismiss(false));
          noticeEl.addEventListener("keydown", (ke: KeyboardEvent) => {
            if (ke.key === "Escape") dismiss(false);
            if (ke.key === "Enter") dismiss(true);
          });
        });

        if (!confirmed) return;
      }

      await plugin.openExternalFile(resolvedPath);
    } catch (e) {
      new Notice(`Error opening external file: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}
