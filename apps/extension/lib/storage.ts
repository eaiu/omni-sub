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
    endpoint: { ...base.endpoint, ...(patch.endpoint ?? {}) },
    asr: { ...base.asr, ...(patch.asr ?? {}) },
    fastTrack: { ...base.fastTrack, ...(patch.fastTrack ?? {}) },
    qualityMt: { ...base.qualityMt, ...(patch.qualityMt ?? {}) },
    overlayStyle: { ...base.overlayStyle, ...(patch.overlayStyle ?? {}) },
    glossary: patch.glossary ? { ...patch.glossary } : { ...base.glossary }
  };
}

export async function loadSettings(): Promise<OmniSubSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = stored[SETTINGS_KEY] as Partial<OmniSubSettings> | undefined;
  return mergeSettings(DEFAULT_SETTINGS, raw);
}

export async function saveSettings(patch: Partial<OmniSubSettings>): Promise<OmniSubSettings> {
  const current = await loadSettings();
  const next = mergeSettings(current, patch);
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}
