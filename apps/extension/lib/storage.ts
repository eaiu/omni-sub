import { DEFAULT_SETTINGS, type OmniSubSettings } from '@omni-sub/protocol';

const SETTINGS_KEY = 'omnisub_settings_v1';
const SYNC_BACKUP_KEY = 'omnisub_settings_sync_v1';
const MAX_SYNC_ITEM_BYTES = 7200;

export function mergeSettings(
  base: OmniSubSettings,
  patch?: Partial<OmniSubSettings> | null
): OmniSubSettings {
  if (!patch) return { ...base };
  return {
    ...base,
    ...patch,
    version: DEFAULT_SETTINGS.version,
    endpoint: { ...base.endpoint, ...(patch.endpoint ?? {}) },
    asr: { ...base.asr, ...(patch.asr ?? {}) },
    fastTrack: { ...base.fastTrack, ...(patch.fastTrack ?? {}) },
    qualityMt: { ...base.qualityMt, ...(patch.qualityMt ?? {}) },
    overlayStyle: { ...base.overlayStyle, ...(patch.overlayStyle ?? {}) },
    subbedSync: { ...base.subbedSync, ...(patch.subbedSync ?? {}) },
    glossary: patch.glossary ? { ...patch.glossary } : { ...base.glossary }
  };
}

/**
 * Migrates legacy v1/v2 settings cleanly to v3 (v0.4.0):
 * - Preserves user's endpoint, models, glossary, bilingualPolicy, displayMode, and overlayStyle.
 * - Upgrades untouched slow v1 defaults to faster defaults, and fills v2/v3 defaults seamlessly.
 */
export function migrateSettings(raw?: Record<string, unknown> | null): {
  settings: OmniSubSettings;
  migrated: boolean;
} {
  if (!raw || typeof raw !== 'object') {
    return { settings: mergeSettings(DEFAULT_SETTINGS), migrated: false };
  }

  const rawVersion = typeof raw.version === 'number' ? raw.version : 1;
  const merged = mergeSettings(DEFAULT_SETTINGS, raw as Partial<OmniSubSettings>);

  if (rawVersion >= DEFAULT_SETTINGS.version) {
    return { settings: merged, migrated: false };
  }

  if (rawVersion < 2) {
    const rawAsr = (raw.asr && typeof raw.asr === 'object'
      ? raw.asr
      : undefined) as Record<string, unknown> | undefined;

    // Only upgrade legacy v1 ASR defaults if user had the original slow v0.2.0 preset untouched
    if (
      rawAsr?.engine === 'omlx-realtime-ws' &&
      (rawAsr.maxChunkMs === 6500 || rawAsr.maxChunkMs === undefined)
    ) {
      merged.asr.engine = DEFAULT_SETTINGS.asr.engine;
      merged.asr.maxChunkMs = DEFAULT_SETTINGS.asr.maxChunkMs;
      if (rawAsr.vadSilenceMs === 420 || rawAsr.vadSilenceMs === undefined) {
        merged.asr.vadSilenceMs = DEFAULT_SETTINGS.asr.vadSilenceMs;
      }
    }

    if (raw.pretranslateLookaheadSec === 45) {
      merged.pretranslateLookaheadSec = DEFAULT_SETTINGS.pretranslateLookaheadSec;
    }
  }

  merged.version = DEFAULT_SETTINGS.version;
  return { settings: merged, migrated: true };
}

export function exportSettingsJson(settings: OmniSubSettings): string {
  return JSON.stringify(
    {
      schema: 'omnisub-config',
      exportedAt: new Date().toISOString(),
      settings
    },
    null,
    2
  );
}

export function parseImportedSettingsJson(rawJson: string): OmniSubSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('配置文件不是有效的 JSON 格式');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('配置文件内容格式无效');
  }
  const obj = parsed as Record<string, unknown>;
  const candidate =
    obj.schema === 'omnisub-config' && obj.settings && typeof obj.settings === 'object'
      ? (obj.settings as Record<string, unknown>)
      : obj;

  if (!candidate.endpoint && !candidate.asr && !candidate.qualityMt && !candidate.bilingualPolicy) {
    throw new Error('未检测到有效的 OmniSub 配置字段');
  }
  return migrateSettings(candidate).settings;
}

async function mirrorToSyncStorage(settings: OmniSubSettings): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.sync) return;
  try {
    const serialized = JSON.stringify(settings);
    if (serialized.length <= MAX_SYNC_ITEM_BYTES) {
      await chrome.storage.sync.set({ [SYNC_BACKUP_KEY]: settings });
    } else {
      // Keep essential models/endpoint/sync config under Chrome's 8KB per-item sync quota
      const compact: OmniSubSettings = {
        ...settings,
        glossary: Object.fromEntries(Object.entries(settings.glossary).slice(0, 40))
      };
      await chrome.storage.sync.set({ [SYNC_BACKUP_KEY]: compact });
    }
  } catch {
    // Sync storage quota or profile sync disabled — local storage remains authoritative
  }
}

export async function loadSettings(): Promise<OmniSubSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  let raw = stored[SETTINGS_KEY] as Record<string, unknown> | undefined;
  let restoredFromSync = false;

  // Automatic recovery from chrome.storage.sync if local storage is empty (e.g., new profile/reinstall)
  if (!raw && typeof chrome !== 'undefined' && chrome.storage?.sync) {
    try {
      const synced = await chrome.storage.sync.get(SYNC_BACKUP_KEY);
      const syncRaw = synced[SYNC_BACKUP_KEY] as Record<string, unknown> | undefined;
      if (syncRaw && typeof syncRaw === 'object') {
        raw = syncRaw;
        restoredFromSync = true;
      }
    } catch {
      // ignore sync unavailable
    }
  }

  const { settings, migrated } = migrateSettings(raw);
  if (migrated || restoredFromSync) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
    if (migrated) {
      void mirrorToSyncStorage(settings);
    }
  }
  return settings;
}

export async function saveSettings(patch: Partial<OmniSubSettings>): Promise<OmniSubSettings> {
  const current = await loadSettings();
  const next = mergeSettings(current, patch);
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  void mirrorToSyncStorage(next);
  return next;
}

export async function replaceSettingsFromJson(rawJson: string): Promise<OmniSubSettings> {
  const next = parseImportedSettingsJson(rawJson);
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  void mirrorToSyncStorage(next);
  return next;
}
