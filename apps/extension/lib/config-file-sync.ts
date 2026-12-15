import type { OmniSubSettings } from '@omni-sub/protocol';
import { exportSettingsJson } from './storage.js';

const HANDLE_DB_NAME = 'omnisub_config_handles_v1';
const HANDLE_STORE = 'handles';
const HANDLE_KEY = 'bound_config_file';

interface WritableFileHandle extends FileSystemFileHandle {
  queryPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>;
}

interface PickerWindow {
  showSaveFilePicker?: (opts?: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<WritableFileHandle>;
}

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(HANDLE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(HANDLE_STORE)) {
        req.result.createObjectStore(HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open config handle DB'));
  });
}

async function saveFileHandle(handle: WritableFileHandle): Promise<void> {
  const db = await openHandleDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(HANDLE_STORE, 'readwrite');
    tx.objectStore(HANDLE_STORE).put(handle, HANDLE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save file handle'));
  });
}

async function loadFileHandle(): Promise<WritableFileHandle | null> {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await openHandleDb();
    return await new Promise<WritableFileHandle | null>((resolve) => {
      const tx = db.transaction(HANDLE_STORE, 'readonly');
      const req = tx.objectStore(HANDLE_STORE).get(HANDLE_KEY);
      req.onsuccess = () => resolve((req.result as WritableFileHandle | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export function supportsLocalConfigBinding(): boolean {
  return typeof (window as unknown as PickerWindow).showSaveFilePicker === 'function';
}

export async function getBoundConfigFileName(): Promise<string | null> {
  const handle = await loadFileHandle();
  return handle?.name ?? null;
}

/**
 * Prompts the user to pick/create a local `omnisub.config.json` file on macOS/Windows/Linux,
 * persists the FileSystemFileHandle in IndexedDB, and immediately writes current settings.
 */
export async function bindLocalConfigFile(settings: OmniSubSettings): Promise<string> {
  const picker = (window as unknown as PickerWindow).showSaveFilePicker;
  if (!picker) {
    throw new Error('当前浏览器不支持 File System Access API，请使用导出 JSON 备份');
  }
  const handle = await picker({
    suggestedName: 'omnisub.config.json',
    types: [
      {
        description: 'OmniSub Config JSON',
        accept: { 'application/json': ['.json'] }
      }
    ]
  });

  const writable = await handle.createWritable();
  await writable.write(exportSettingsJson(settings));
  await writable.close();
  await saveFileHandle(handle);
  return handle.name;
}

/**
 * Automatically mirrors saved settings to the bound local `omnisub.config.json` file.
 * Requests write permission only when `interactive` is true (e.g. triggered from Save button click).
 */
export async function syncConfigToBoundFile(
  settings: OmniSubSettings,
  interactive = false
): Promise<boolean> {
  const handle = await loadFileHandle();
  if (!handle) return false;
  try {
    let perm = (await handle.queryPermission?.({ mode: 'readwrite' })) ?? 'granted';
    if (perm !== 'granted' && interactive && handle.requestPermission) {
      perm = await handle.requestPermission({ mode: 'readwrite' });
    }
    if (perm !== 'granted') return false;
    const writable = await handle.createWritable();
    await writable.write(exportSettingsJson(settings));
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

export async function readBoundLocalConfigFile(): Promise<string | null> {
  const handle = await loadFileHandle();
  if (!handle) return null;
  let perm = (await handle.queryPermission?.({ mode: 'read' })) ?? 'granted';
  if (perm !== 'granted' && handle.requestPermission) {
    perm = await handle.requestPermission({ mode: 'read' });
  }
  if (perm !== 'granted') return null;
  const file = await handle.getFile();
  return await file.text();
}
