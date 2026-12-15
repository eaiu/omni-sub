import { DEFAULT_SETTINGS, type OmniSubSettings } from '@omni-sub/protocol';

const SETTINGS_KEY = 'omnisub_settings_v1';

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
    glossary: patch.glossary ? { ...patch.glossary } : { ...base.glossary }
  };
}

/**
 * Migrates legacy v1 settings (v0.2.0) cleanly to v2 (v0.3.0):
 * - Preserves user's endpoint, models, glossary, bilingualPolicy, displayMode, and overlayStyle.
 * - Upgrades untouched slow v1 defaults (e.g. omlx-realtime-ws / 6500ms chunk / 45s lookahead)
 *   to faster v2 defaults, and activates persistent cache + packed batching + warmup.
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

  merged.version = DEFAULT_SETTINGS.version;
  return { settings: merged, migrated: true };
}

export async function loadSettings(): Promise<OmniSubSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = stored[SETTINGS_KEY] as Record<string, unknown> | undefined;
  const { settings, migrated } = migrateSettings(raw);
  if (migrated) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
  }
  return settings;
}

export async function saveSettings(patch: Partial<OmniSubSettings>): Promise<OmniSubSettings> {
  const current = await loadSettings();
  const next = mergeSettings(current, patch);
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}
