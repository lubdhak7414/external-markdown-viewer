// Electron is provided by Obsidian at runtime; declare only what the plugin uses.
declare module "electron" {
  interface Dialog {
    showOpenDialog(options: object): Promise<{ canceled: boolean; filePaths: string[] }>;
  }
  export const dialog: Dialog;
  export const remote: { dialog: Dialog } | undefined;
  export const shell: { showItemInFolder(fullPath: string): void };
  export const webUtils: { getPathForFile(file: File): string };
}
