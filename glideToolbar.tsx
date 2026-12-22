import { addHeaderBarButton, HeaderBarButton, removeHeaderBarButton } from "@api/HeaderBar";
import { useSettings } from "@api/Settings";
import { disableStyle, enableStyle } from "@api/Styles";
import { addThemeChangeListener, removeThemeChangeListener } from "@api/Themes";
import { Switch } from "@components/Switch";
import type { RenderModalProps } from "@vencord/discord-types";
import { AccessibilityStore, closeModal, Modal, openModal, useEffect, useRef, useState } from "@webpack/common";
import type { CSSProperties, KeyboardEvent, SVGProps } from "react";

import type { LanguagePack } from "./glideLangTypes";
import { glideCopy, glideCount, glideDir, glideFeatureText, useGlideLocale } from "./glideLocale";
import {
    activeGlideTheme, type Feature, getGlideQuality, getGlideSpeed, getMotionDuration, type GlideQuality,
glideSettings, installedGlideTheme, qualityModes, setFeatureEnabled,
    setGlideQuality, setGlideSpeed, setGlideTheme, type Speed, speeds, themeFile
} from "./glideSettings";
import style from "./glideToolbar.css?managed";
import { type CollectionTheme, getActiveCollectionThemes, getCollectionThemes, setCollectionTheme } from "./themeCollection";

const buttonId = "glide-motion-controls";
const modalKey = "GlideMotion/QuickSettings";
const groups = [
    { id: "voice", keys: ["speaking", "roster", "voiceChrome", "selfTransition", "roomTravel"] },
    { id: "stage", keys: ["focus", "fullscreen", "callControls", "sideChat", "activity"] },
    { id: "chat", keys: ["message", "reactions", "composer", "images", "search", "profile", "members", "navigation"] },
    { id: "interface", keys: ["selection", "folders", "categories", "popovers", "scrolling", "motionBlur"] }
] as const satisfies readonly { id: string; keys: readonly Feature[]; }[];
type Group = typeof groups[number]["id"];
type GlyphName = Feature | Group | "theme" | "tempo" | "quality" | "refresh";

// Drawn on the same 24-unit grid. These are paths rather than remote assets or emoji.
const paths: Record<GlyphName, string> = {
    voice: "M3 10v4m4-8v12m5-15v18m5-16v14m4-9v4",
    stage: "M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 17V7A1.5 1.5 0 0 1 4 5.5Zm4 15h8M9 10l5.5 2L9 14.5Z",
    chat: "M4 3.8h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8l-4.5 3V14A2 2 0 0 1 2 12V6a2.2 2.2 0 0 1 2-2.2Zm5 13.6h7l4.8 3.1v-3.3a2 2 0 0 0 1.2-1.8v-6",
    interface: "M3 6h7m5 0h6M3 12h13m4 0h1M3 18h3m5 0h10M10 4v4m6 2v4M7 16v4",
    speaking: "M4.6 15.1a7.9 7.9 0 0 1 0-6.2m14.8 0a7.9 7.9 0 0 1 0 6.2M2 17.4a11.8 11.8 0 0 1 0-10.8m20 0a11.8 11.8 0 0 1 0 10.8M8 11v2m4-6v10m4-8v6",
    roster: "M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v5H3zM14 17.5h7m-3.5-3.5v7",
    selfTransition: "M12 4h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5M2 12h12m-4-4 4 4-4 4",
    roomTravel: "M3 4h8v4H3zM13 16h8v4h-8zM6 11v3a4 4 0 0 0 4 4m5-12h2a2 2 0 0 1 2 2v4m-3-3 3 3 3-3",
    focus: "M3 7V4h5m8 0h5v5m0 7v4h-5M8 20H3v-4m3-5h7v6H6zM13 11l4-4",
    fullscreen: "M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6m1-11 5.5 5.5m5 5 5.5 5.5",
    sideChat: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm10 0v14m3-10h1m-1 4h1",
    activity: "M7 7h10c2 0 3.3 1.4 3.7 3.5l.9 4.9c.4 2.7-2 3.9-3.8 2.3L15.5 15h-7l-2.4 2.7c-1.8 1.6-4.1.4-3.7-2.3l.9-4.9C3.7 8.3 5.2 7 7 7Zm.7 3v3.4M6 11.7h3.4m6.3-1h.1m2.3 2h.1",
    message: "M3.3 5.5h17.4v11H9l-5.7 4v-15Zm4 4h9.5m-9.5 3.5h6",
    profile: "M3 5h18v14H3zM11 5v14m2.8-4.3c.4-1.8 3.8-1.8 4.3 0m-1-5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0",
    members: "M6.5 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-5 8v-1a5 5 0 0 1 10 0v1m2-13h6m-6 5h8m-8 5h6",
    navigation: "M3 6h10m-3-3 3 3-3 3m11 9H11m3-3-3 3 3 3M5 10v5m14-6v4",
    folders: "M2.5 7V5.5h6L11 8h8.5v2m-17-1h19l-2 9H4z",
    scrolling: "M7 4h9m-9 4h7m-7 4h5m5-2v10m-3.2-3.2L17 20l3.2-3.2",
    motionBlur: "M2 8h6m-7 4h5m-3 4h5m13-4a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z",
    images: "M3 5.5h15v13H3zM4 17l4-4.8 3 2.8 2-2 4 3.5M7 9h.1M17 3h4v4m-5 1 5-5",
    categories: "M3 5l2.5 2.5L8 5m3 1h10M6 11v7m0-5h3m-3 5h3m3-5h8m-8 5h6",
    composer: "M7 3 3 7l4 4M3 7h8a4 4 0 0 1 4 4M4 14h10m-10 5h7m3 .8 5.4-5.4 2.2 2.2-5.4 5.4H14z",
    popovers: "M4 3.5h14a2 2 0 0 1 2 2v3M5.5 8.5h14a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 4 19v-9a1.5 1.5 0 0 1 1.5-1.5Zm2 4.5h9m-9 4h6",
    selection: "M2.5 9.5h2v5h-2zM8 4h12m-12 8h9m-9 8h12",
    search: "M13.5 10a5.5 5.5 0 1 1-11 0 5.5 5.5 0 1 1 11 0ZM12 14l4.8 5m.8-13H22m-4.4 4.5H22m-2.8 4.5H22",
    reactions: "M17 11.5a7 7 0 1 1-6.8-7m-3 6h.1m3.7 0h.1m-4 3.2c1.5 2 3.5 2 5 0m3.9-10.2.9 2.7 2.9.9-2.9 1-.9 2.7-1-2.7-2.8-1 2.8-.9z",
    voiceChrome: "M2.5 5.5h19v13h-19zM5.5 15a3.6 3.6 0 0 1 7 0m-1.6-5.3a1.9 1.9 0 1 1-3.8 0 1.9 1.9 0 0 1 3.8 0Zm4.8 4.3v-2m2.5 2v-5",
    callControls: "M4 3.5h16M3 8V6m18 2V6M3 10.5h18m-15 4h12a2.5 2.5 0 0 1 0 5H6a2.5 2.5 0 0 1 0-5Zm2 2.5h.2m3.7 0h.2m3.7 0h.2",
    theme: "M12 3 21 8l-9 5-9-5 9-5Zm-8 9 8 4.5 8-4.5m-16 4 8 4.5 8-4.5",
    refresh: "M19.5 9.5a7.7 7.7 0 1 0 .1 5.2m0-10.1v5h-5",
    quality: "M6 6h12v12H6zM9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3m-12-3h2l1-2 2 4 1-2h1",
    tempo: "M3 16a9 9 0 1 1 18 0m-9-3 4-5m-5.3 6.8a1.7 1.7 0 1 0 2.6-2.2 1.7 1.7 0 0 0-2.6 2.2"
};
const tempoLine: Record<Speed, string> = {
    fast: "M2 14h3.5L9 4h11",
    normal: "M2 14h3c3 0 4-10 8-10h7",
    soft: "M2 14h2c5 0 6-10 12-10h4",
    extra: "M2 14c9 0 8-10 18-10"
};
let registered = false;
let opened: string | undefined;

function Glyph({ name, size = 20 }: { name: GlyphName; size?: number; }) {
    return <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

function GlideIcon({ width = 20, height = 20, color = "currentColor" }: SVGProps<SVGSVGElement>) {
    return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" width={width} height={height} fill="none"
        stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.5 15.4h3.7c4.2 0 4.9-9.4 10.4-9.4h4.9" /><path d="M6.3 19h2.8c4.8 0 5.1-9 10.5-9h1.9" opacity=".65" />
    </svg>;
}

function SettingsRow({ id, title, detail, checked, onChange, disabled }: {
    id: Feature | "theme"; title: string; detail: string; checked: boolean; onChange(value: boolean): void; disabled?: boolean;
}) {
    const key = "vc-glide-pref-" + id;
    return <div className="vc-glide-quick-row" data-checked={checked} data-feature={id}>
        <span className="vc-glide-quick-feature-icon"><Glyph name={id} size={19} /></span>
        <div className="vc-glide-quick-rowcopy">
            <label htmlFor={key} id={key + "-name"}>{title}</label>
            <span id={key + "-detail"}>{detail}</span>
        </div>
        <Switch id={key} checked={checked} onChange={onChange} disabled={disabled}
            aria-labelledby={key + "-name"} aria-describedby={key + "-detail"} />
    </div>;
}

function tabKey(event: KeyboardEvent<HTMLButtonElement>, i: number, select: (i: number) => void) {
    const dir = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1;
    const dest = event.key === "Home" ? 0 : event.key === "End" ? groups.length - 1
        : event.key === "ArrowRight" ? (i + dir + groups.length) % groups.length
            : event.key === "ArrowLeft" ? (i - dir + groups.length) % groups.length : -1;
    if (dest < 0) return;
    event.preventDefault();
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[dest]?.focus({ preventScroll: true });
    select(dest);
}

type Catalogue = { phase: "loading" | "ready" | "error"; entries: readonly CollectionTheme[]; };
const mixedTheme = "::multiple::"; // Colons cannot occur in a Windows theme filename.

function CollectionPicker({ strings }: { strings: LanguagePack["collection"]; }) {
    // This component exists only on the Interface tab. It never writes on mount, scan, or a native theme event.
    const [catalogue, setCatalogue] = useState<Catalogue>({ phase: "loading", entries: [] });
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState(false);
    const active = useRef(false);
    const lock = useRef(false);
    const refresh = useRef<() => void>(() => {});
    useEffect(() => {
        let alive = true;
        active.current = true;
        let sequence = 0;
        let timer: number | undefined;
        function scan(announce = false) {
            const ticket = ++sequence;
            if (announce) setCatalogue(old => ({ phase: "loading", entries: old.entries }));
            void getCollectionThemes().then(entries => {
                if (alive && ticket === sequence) setCatalogue({ phase: "ready", entries });
            }, () => {
                if (alive && ticket === sequence) setCatalogue(old => ({ phase: "error", entries: old.entries }));
            });
        }
        const onNativeChange = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => { if (alive) scan(); }, 90);
        };
        refresh.current = () => {
            if (lock.current) return;
            window.clearTimeout(timer);
            setSaveError(false);
            scan(true);
        };
        addThemeChangeListener(onNativeChange);
        scan();
        return () => {
            alive = false;
            active.current = false;
            refresh.current = () => {};
            window.clearTimeout(timer);
            removeThemeChangeListener(onNativeChange);
        };
    }, []);

    const { phase, entries } = catalogue;
    const enabled = getActiveCollectionThemes(entries);
    const value = enabled.length > 1 ? mixedTheme : enabled[0] ?? "";
    const status = saveError ? strings[7] : phase === "loading" ? strings[2] : phase === "error" ? strings[3] : !entries.length ? strings[4] : "";
    const canChoose = phase === "ready" && entries.length > 0 && !saving;
    async function choose(next: string) {
        if (lock.current || !canChoose || next === value || next === mixedTheme || (next && !entries.some(it => it.fileName === next))) return;
        lock.current = true;
        setSaving(true);
        setSaveError(false);
        try {
            // The writer re-reads native metadata and enabledThemes before committing; never infer ownership from a display name.
            const saved = await setCollectionTheme(entries, next || undefined);
            if (active.current) setSaveError(!saved);
        } catch {
            if (active.current) setSaveError(true);
        } finally {
            lock.current = false;
            if (active.current) setSaving(false);
        }
    }
    const optionLabel = (entry: CollectionTheme) => entry.version ? entry.name + " · " + entry.version : entry.name;
    return <div className="vc-glide-quick-collection">
        <label htmlFor="vc-glide-collection-theme"><Glyph name="theme" size={17} />{strings[0]}</label>
        <div className="vc-glide-quick-collection-controls">
            <select id="vc-glide-collection-theme" value={value} disabled={!canChoose} aria-describedby={status ? "vc-glide-collection-status" : undefined}
                onChange={event => { void choose(event.currentTarget.value); }}>
                <option value="">{phase !== "ready" && !entries.length ? "…" : strings[1]}</option>
                {value === mixedTheme && <option value={mixedTheme} disabled>{strings[6]}</option>}
                {entries.map(entry => <option key={entry.fileName} value={entry.fileName} dir="auto">
                    {optionLabel(entry)}{entries.some(other => other !== entry && optionLabel(other) === optionLabel(entry)) ? " (" + entry.fileName + ")" : ""}
                </option>)}
            </select>
            <button type="button" className="vc-glide-quick-refresh" aria-label={strings[5]} title={strings[5]}
                disabled={saving || phase === "loading"} onClick={() => refresh.current()}><Glyph name="refresh" size={17} /></button>
        </div>
        <div id="vc-glide-collection-status" role="status" aria-live="polite">{status}</div>
    </div>;
}

function QuickSettings(props: RenderModalProps) {
    const locale = useGlideLocale();
    const copy = glideCopy(locale);
    const options = glideSettings.use();
    useSettings(["enabledThemes"]);
    const [section, setSection] = useState(0);
    const [switched, setSwitched] = useState(false);
    const selectSection = (next: number) => {
        if (next !== section) { setSwitched(true); setSection(next); }
    };
    const [disk, setDisk] = useState<{ file?: string; state: "loading" | "ready" | "error"; }>({ state: "loading" });
    useEffect(() => {
        let alive = true;
        void installedGlideTheme().then(
            file => { if (alive) setDisk({ state: "ready", file }); },
            () => { if (alive) setDisk({ state: "error" }); }
        );
        return () => { alive = false; };
    }, []);
    const activeTheme = activeGlideTheme();
    const availableFile = activeTheme ?? disk.file;
    const currentSpeed = getGlideSpeed();
    const quality = getGlideQuality();
    const qualityDetail = copy.quality[4 + qualityModes.indexOf(quality)];
    const group = groups[section];
    const reveal = switched && quality !== "economy" && options.navigation !== false && AccessibilityStore?.useReducedMotion !== true;
    const pacing = { "--gl-q-section-time": getMotionDuration(145) + "ms" } as CSSProperties;
    const enabled = group.keys.filter(key => options[key] !== false).length;
    return <Modal {...props} size="lg" title={<span className="vc-glide-quick-brand" lang={locale} dir={glideDir(locale)}>
        <span className="vc-glide-quick-mark"><GlideIcon width={31} height={31} /></span>
        <span className="vc-glide-quick-brandname">Glide<span>{copy.ui[1]}</span></span>
    </span>}>
        <div className="vc-glide-quick" style={pacing} lang={locale} dir={glideDir(locale)}>
            <div className="vc-glide-quick-tempo">
                <h3 id="vc-glide-tempo-label"><Glyph name="tempo" size={17} />{copy.ui[2]}</h3>
                <div className="vc-glide-quick-speeds" role="radiogroup" aria-labelledby="vc-glide-tempo-label">
                    {speeds.map((speed, i) => <label key={speed.value} className="vc-glide-quick-preset">
                        <input type="radio" name="vc-glide-quick-speed" checked={currentSpeed === speed.value}
                            value={speed.value} onChange={() => setGlideSpeed(speed.value)} />
                        <span><svg aria-hidden="true" focusable="false" viewBox="0 0 22 18" width="21" height="17"
                            fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d={tempoLine[speed.value]} /></svg><bdi>{copy.speeds[i]}</bdi></span>
                    </label>)}
                </div>
                <div className="vc-glide-quick-quality">
                    <div className="vc-glide-quick-quality-info">
                        <label htmlFor="vc-glide-quality"><Glyph name="quality" size={17} />{copy.quality[0]}</label>
                        <span id="vc-glide-quality-help">{qualityDetail}</span>
                    </div>
                    <select id="vc-glide-quality" value={quality} aria-describedby="vc-glide-quality-help"
                        onChange={event => setGlideQuality(event.currentTarget.value as GlideQuality)}>
                        {qualityModes.map((mode, i) => <option key={mode} value={mode}>{copy.quality[i + 1]}</option>)}
                    </select>
                </div>
            </div>
            <div className="vc-glide-quick-sections" role="tablist" aria-label={copy.ui[4]}>
                {groups.map((item, i) => <button key={item.id} id={"vc-glide-tab-" + item.id} type="button" role="tab"
                    tabIndex={section === i ? 0 : -1} aria-selected={section === i} aria-controls={"vc-glide-panel-" + item.id}
                    onKeyDown={event => tabKey(event, i, selectSection)} onClick={() => selectSection(i)}>
                    <Glyph name={item.id} size={18} /><span>{copy.tabs[i]}</span>
                </button>)}
            </div>
            {groups.map(item => <section key={item.id} role="tabpanel" hidden={group.id !== item.id}
                tabIndex={0} id={"vc-glide-panel-" + item.id} aria-labelledby={"vc-glide-tab-" + item.id}
                className="vc-glide-quick-panel" data-reveal={group.id === item.id && reveal}>
                {group.id === item.id && <>
                    <div className="vc-glide-quick-sectionhead"><h3>{copy.panels[section]}</h3>
                        <span className="vc-glide-quick-count">{glideCount(locale, enabled, group.keys.length)}</span></div>
                    {group.id === "interface" && <CollectionPicker strings={copy.collection} />}
                    <div className="vc-glide-quick-list">
                        {group.keys.map(key => <SettingsRow key={key} id={key} title={glideFeatureText(key, copy)[0]}
                            detail={glideFeatureText(key, copy)[1]} checked={options[key] !== false} onChange={value => setFeatureEnabled(key, value)} />)}
                    </div>
                    {group.id === "interface" && <div className="vc-glide-quick-theme">
                        <SettingsRow id="theme" title={copy.ui[6]} checked={!!activeTheme} disabled={!availableFile}
                            detail={availableFile ? copy.ui[7]
                                : disk.state === "loading" ? copy.ui[8]
                                    : disk.state === "error" ? copy.ui[9] : copy.ui[10]}
                            onChange={value => setGlideTheme(availableFile ?? themeFile, value)} />
                    </div>}
                </>}
            </section>)}
        </div>
    </Modal>;
}

function showSettings() {
    if (!registered || opened) return;
    opened = openModal(props => <QuickSettings {...props} />, {
        modalKey, onCloseCallback: () => { opened = undefined; }
    });
}

function ToolbarButton() {
    const label = glideCopy(useGlideLocale()).ui[0];
    return <HeaderBarButton icon={GlideIcon} tooltip={label} aria-label={label}
        iconSize={20} position="bottom" onClick={showSettings} />;
}

export function startGlideToolbar() {
    if (registered) return;
    enableStyle(style);
    addHeaderBarButton(buttonId, ToolbarButton, 1400);
    registered = true;
}

export function stopGlideToolbar() {
    if (!registered) return;
    registered = false;
    removeHeaderBarButton(buttonId);
    if (opened) closeModal(opened);
    opened = undefined;
    disableStyle(style);
}
