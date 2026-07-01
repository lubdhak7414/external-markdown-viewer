import { Notice } from "obsidian";
import type ExternalMarkdownViewer from "./main";
import path from "path";
import fs from "fs";

const CONFIRM_TIMEOUT_MS = 30000;

// Secret/credential directories — blocked everywhere, including inside $HOME.
const SENSITIVE_DOTFILE_PATTERNS = [
  /\/\.ssh\//i,
  /\/\.gnupg\//i,
  /\/\.aws\//i,
  /\/\.config\//i,
];

// System locations — blocked only OUTSIDE the user's home directory.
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

// Returns the symlink-resolved real path if it is safe to open, or null if it
// must be blocked. Callers MUST use the returned realpath for the subsequent
// existence check and read, so the path that was validated is the same path
// that gets opened (closes a check-vs-read symlink TOCTOU).
function resolveSafePath(filePath: string, homeDir: string | null): string | null {
  let resolvedPath: string;
  try {
    resolvedPath = fs.realpathSync(filePath);
  } catch {
    // The file itself may not exist yet (or be a broken symlink). Fall back to
    // resolving the parent directory so a symlinked directory still gets
    // caught by the checks below, instead of silently using the unresolved
    // path (which would break the TOCTOU-prevention invariant callers rely
    // on). If even the parent can't be resolved, block.
    try {
      const resolvedDir = fs.realpathSync(path.dirname(filePath));
      resolvedPath = path.join(resolvedDir, path.basename(filePath));
    } catch {
      return null;
    }
  }
  const normalized = resolvedPath.replace(/\\/g, "/");
  const extension = path.extname(normalized).toLowerCase();
  if (extension !== ".md" && extension !== ".markdown") {
    return null;
  }
  // Secret-directory patterns always apply, even within home.
  for (const pattern of SENSITIVE_DOTFILE_PATTERNS) {
    if (pattern.test(normalized)) {
      return null;
    }
  }
  const normalizedHome = homeDir
    ? homeDir.replace(/\\/g, "/").replace(/\/+$/, "")
    : null;
  const underHome =
    !!normalizedHome &&
    (normalized === normalizedHome || normalized.startsWith(normalizedHome + "/"));
  if (!underHome) {
    for (const pattern of SENSITIVE_SYSTEM_PATTERNS) {
      if (pattern.test(normalized)) {
        return null;
      }
    }
  }
  return resolvedPath;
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

      let homeDir: string | null = null;
      try {
        const os = await import("os");
        homeDir = os.homedir();
        try {
          homeDir = fs.realpathSync(homeDir);
        } catch {
          // Keep the unresolved home dir if it can't be realpath'd.
        }
      } catch {
        homeDir = null;
      }

      const safePath = resolveSafePath(resolvedPath, homeDir);
      if (!safePath) {
        new Notice(`Access denied: ${resolvedPath}`);
        return;
      }

      if (!fs.existsSync(safePath)) {
        new Notice(`File not found: ${safePath}`);
        return;
      }

      if (plugin.settings.confirmBeforeOpen) {
        const confirmed = await new Promise<boolean>((resolve) => {
          const notice = new Notice(`Open external file: ${safePath}`, 0);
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
            new Notice(`Open cancelled (no response): ${safePath}`);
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

      await plugin.openExternalFile(safePath);
    } catch (e) {
      new Notice(`Error opening external file: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}
