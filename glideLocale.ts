import type { LocaleStore as DiscordLocaleStore } from "@vencord/discord-types";
import { filters, waitFor } from "@webpack";
import { LocaleStore, React } from "@webpack/common";

import packA from "./glideLangA";
import packB from "./glideLangB";
import base from "./glideLangBase";
import { type FeatureKey, featureKeys, type LanguagePack, type LanguagePacks } from "./glideLangTypes";

const packs: LanguagePacks = { ...base, ...packA, ...packB };
const byCode = new Map(Object.keys(packs).map(code => [code.toLowerCase(), code]));
const featureIndexes = Object.fromEntries(featureKeys.map((key, index) => [key, index])) as Record<FeatureKey, number>;

export function resolveGlideLocale(value?: string): string {
    const tag = value?.trim().toLowerCase().replace(/_/g, "-") ?? "";
    const exact = byCode.get(tag);
    if (exact) return exact;
    const [language, ...rest] = tag.split("-");
    if (language === "zh") return rest.some(x => ["hant", "hk", "mo", "tw"].includes(x)) ? "zh-TW" : "zh-CN";
    if (language === "pt") return "pt-BR";
    if (language === "nb" || language === "nn") return "no";
    if (language === "es" && rest.some(x => /^(?:mx|ar|bo|cl|co|cr|cu|do|ec|gt|hn|ni|pa|pe|pr|py|sv|uy|ve|us|419)$/.test(x)))
        return byCode.get("es-419") ?? "es";
    return byCode.get(language) ?? "en";
}

let lateStore: DiscordLocaleStore | undefined;
const listeners = new Set<() => void>();
let observed: DiscordLocaleStore | undefined;
let waiting = false;

export function currentGlideLocale() {
    // Use Discord's selected client language, not the OS language or account data.
    return resolveGlideLocale((LocaleStore ?? lateStore)?.locale || (typeof document !== "undefined" ? document.documentElement?.lang : ""));
}
export const glideCopy = (locale = currentGlideLocale()): LanguagePack => packs[locale] ?? base.en;
export const glideFeatureText = (key: FeatureKey, pack = glideCopy()) => pack.features[featureIndexes[key]];
export const glideDir = (locale: string) => locale === "ar" ? "rtl" : "ltr";

const numbers = new Map<string, Intl.NumberFormat>();
export function glideCount(locale: string, n: number, total: number) {
    let fmt = numbers.get(locale);
    if (!fmt) { fmt = new Intl.NumberFormat(locale); numbers.set(locale, fmt); }
    return glideCopy(locale).ui[5].replace("{n}", fmt.format(n)).replace("{total}", fmt.format(total));
}

function emit() {
    for (const listener of listeners) listener();
}
function bind(store: DiscordLocaleStore | undefined) {
    if (observed === store) return;
    observed?.removeChangeListener(emit);
    observed = store;
    observed?.addChangeListener(emit);
}
function subscribe(cb: () => void) {
    listeners.add(cb);
    const store = LocaleStore ?? lateStore;
    if (store) bind(store);
    else if (!waiting) {
        waiting = true;
        // A toolbar can mount before the common store export has been populated.
        // One startup lookup, regardless of remounts; after unmount retain no UI listener.
        waitFor(filters.byStoreName("LocaleStore"), (ready: DiscordLocaleStore) => {
            lateStore = ready;
            waiting = false;
            if (listeners.size) { bind(LocaleStore ?? ready); emit(); }
        });
    }
    return () => { listeners.delete(cb); if (!listeners.size) bind(undefined); };
}

/** A single native Flux listener serves the open modal and all visible header instances. */
export function useGlideLocale() {
    return React.useSyncExternalStore(subscribe, currentGlideLocale, currentGlideLocale);
}
