import { definePluginSettings, Settings, SettingsStore } from "@api/Settings";
import { OptionType } from "@utils/types";

import { type FeatureKey,featureKeys } from "./glideLangTypes";
import { glideCopy, glideFeatureText } from "./glideLocale";

export type Feature = FeatureKey;
// Keep the original API, but resolve labels at render time. No locale is captured at startup.
export const featureInfo = Object.defineProperties({}, Object.fromEntries(featureKeys.map(key => [
    key, { enumerable: true, get: () => glideFeatureText(key) }
]))) as Record<Feature, readonly [string, string]>;

const speedValues = [["fast", .75], ["normal", 1], ["soft", 1.2], ["extra", 1.45]] as const;
export type Speed = typeof speedValues[number][0];
export const speeds = speedValues.map(([value, factor], i) => ({ value, factor, get label() { return glideCopy().speeds[i]; } }));

export const qualityModes = ["auto", "full", "economy"] as const;
export type GlideQuality = typeof qualityModes[number];

const featureDefs = Object.fromEntries(featureKeys.map(key => [
    key, {
        type: OptionType.BOOLEAN as const, default: true,
        get displayName() { return glideFeatureText(key)[0]; },
        get description() { return glideFeatureText(key)[1]; }
    }
])) as Record<Feature, { type: OptionType.BOOLEAN; displayName: string; description: string; default: boolean; }>;

export const glideSettings = definePluginSettings({
    speed: {
        type: OptionType.SELECT,
        get displayName() { return glideCopy().ui[2]; },
        get description() { return glideCopy().ui[3]; },
        options: speeds.map(({ value }, i) => ({ value, default: value === "soft", get label() { return glideCopy().speeds[i]; } }))
    },
    quality: {
        type: OptionType.SELECT,
        get displayName() { return glideCopy().quality[0]; },
        get description() { return glideCopy().quality[4 + qualityModes.indexOf(getGlideQuality())]; },
        options: qualityModes.map((value, i) => ({ value, default: value === "auto", get label() { return glideCopy().quality[i + 1]; } }))
    },
    ...featureDefs
});

export function getGlideSpeed(): Speed {
    const value = glideSettings.pluginName ? glideSettings.store.speed : "soft";
    return speeds.find(preset => preset.value === value)?.value ?? "soft";
}

export function setGlideSpeed(speed: Speed) {
    if (glideSettings.pluginName && speeds.some(preset => preset.value === speed)) glideSettings.store.speed = speed;
}

export function getGlideQuality(): GlideQuality {
    const value = glideSettings.pluginName ? glideSettings.store.quality : "auto";
    return value === "full" || value === "economy" ? value : "auto";
}

export function setGlideQuality(value: GlideQuality) {
    if (glideSettings.pluginName && qualityModes.includes(value) && glideSettings.store.quality !== value)
        glideSettings.store.quality = value;
}

export function getMotionDuration(base: number): number {
    if (!Number.isFinite(base) || base <= 0) return 0;
    const speed = getGlideSpeed();
    const preset = speeds.find(item => item.value === speed)!;
    return Math.max(1, Math.round(base * preset.factor));
}

export function isFeatureEnabled(feature: Feature): boolean {
    // Module loading can precede Equicord assigning the plugin's settings ID.
    return !glideSettings.pluginName || glideSettings.store[feature] !== false;
}

export function setFeatureEnabled(feature: Feature, enabled: boolean) {
    if (glideSettings.pluginName && Object.hasOwn(featureInfo, feature)) glideSettings.store[feature] = enabled;
}

export function subscribeGlideSettings(cb: () => void): () => void {
    // Only the configuration of this plugin. Do not restart modules on a
    // change to an unrelated plugin, or to the native enabled flag itself.
    const path = "plugins." + (glideSettings.pluginName || "GlideMotion");
    const onChange = (_value: unknown, key: string) => {
        const option = key.slice(path.length + 1);
        if (option === "speed" || option === "quality" || Object.hasOwn(featureInfo, option)) cb();
    };
    SettingsStore.addPrefixChangeListener(path, onChange);
    return () => SettingsStore.removePrefixChangeListener(path, onChange);
}

export const themeFile = "Glide.theme.css";
const matchesGlide = (name: string) => name.toLowerCase() === themeFile.toLowerCase();

export function activeGlideTheme(): string | undefined {
    return Settings.enabledThemes.find(matchesGlide);
}

export async function installedGlideTheme(): Promise<string | undefined> {
    const entries = await VencordNative.themes.getThemesList();
    const exact = entries.find(it => it.fileName === themeFile);
    return exact?.fileName ?? entries.find(it => matchesGlide(it.fileName))?.fileName;
}

export function setGlideTheme(file: string, enabled: boolean) {
    if (!matchesGlide(file)) return;
    const current = Settings.enabledThemes;
    if (enabled === current.some(matchesGlide)) return;
    // Equicord persists and reapplies enabledThemes. Keep unrelated entries,
    // order, activation modes, external links and QuickCSS exactly as they are.
    Settings.enabledThemes = enabled ? [...current, file] : current.filter(name => !matchesGlide(name));
}
