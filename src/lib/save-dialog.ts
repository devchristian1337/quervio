// The system's Save dialog, for every file the app writes.
import * as dialog from "@tauri-apps/plugin-dialog";
import { api } from "@/lib/api";

/** A bare file name starts in a folder the user can write to (see `save_folder` in platform.rs). */
export async function save(options: dialog.SaveDialogOptions): Promise<string | null> {
  const name = options.defaultPath;
  if (!name || /[\\/]/.test(name)) return dialog.save(options);
  const folder = await api.saveFolder();
  return dialog.save(folder ? { ...options, defaultPath: `${folder.replace(/\/$/, "")}/${name}` } : options);
}
