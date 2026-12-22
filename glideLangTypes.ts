/** Keys below are persisted, never inferred from translated text. */
export const featureKeys = [
    "focus", "roster", "selfTransition", "activity", "sideChat", "fullscreen", "roomTravel", "scrolling",
    "message", "navigation", "profile", "speaking", "motionBlur", "members", "folders",
    "images", "categories", "composer", "popovers", "selection", "search", "reactions",
    "voiceChrome", "callControls"
] as const;
export type FeatureKey = typeof featureKeys[number];
type Row = readonly [title: string, detail: string];
type Rows<Keys extends readonly unknown[]> = { readonly [K in keyof Keys]: Row; };
type Four = readonly [string, string, string, string];

export interface LanguagePack {
    ui: readonly [tooltip: string, subtitle: string, tempo: string, tempoDescription: string, categories: string,
        enabledCount: string, themeTitle: string, themeDetail: string, themeLoading: string, themeError: string, themeMissing: string];
    tabs: Four;
    panels: Four;
    speeds: Four;
    quality: readonly [title: string, auto: string, full: string, economy: string, autoDetail: string, fullDetail: string, economyDetail: string];
    collection: readonly [title: string, none: string, loading: string, readError: string, empty: string, refresh: string, multiple: string, applyError: string];
    features: Rows<typeof featureKeys>;
}

export type LanguagePacks = Record<string, LanguagePack>;
