import { Settings } from "@api/Settings";

export interface CollectionTheme {
    readonly fileName: string;
    readonly name: string;
    readonly version?: string;
}

const owner = "cvzxeov";
const suffix = ".theme.css";
const companion = "glide.theme.css";
let lastChoice = 0;

// The list is metadata from Equicord's GET_THEMES_LIST, not a path or URL
// accepted from a dropdown. Never ask for a theme's CSS, QuickCSS or a URL.
function fileKey(value: unknown): string | undefined {
    if (typeof value !== "string" || value !== value.trim() || value.startsWith(".")
        || /[/\\:#%?*"<>|]/.test(value) || Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return;
    const key = value.toLowerCase();
    if (key === companion || !key.endsWith(suffix) || key.length <= suffix.length) return;
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) return;
    return key;
}

function display(value: unknown) {
    return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

export async function getCollectionThemes(): Promise<CollectionTheme[]> {
    const headers = await VencordNative.themes.getThemesList();
    if (!Array.isArray(headers)) throw new TypeError("Invalid local theme list");
    // Disqualify colliding names even if one of the files has another author.
    // This protects case-sensitive installations as well as a malformed list.
    const seen = new Map<string, { file: string; member?: CollectionTheme; }>();
    const excluded = new Set<string>();
    for (const header of headers) {
        const file = header?.fileName;
        const key = fileKey(file);
        if (!key || excluded.has(key)) continue;
        const mine = header.author === owner;
        const previous = seen.get(key);
        if (previous) {
            if (previous.file !== file || !!previous.member !== mine) excluded.add(key);
            continue;
        }
        const version = display(header.version);
        const member = mine ? { fileName: file, name: display(header.name) || file.slice(0, -suffix.length), ...(version && { version }) } : undefined;
        seen.set(key, { file, member });
    }
    const result: CollectionTheme[] = [];
    for (const [key, { member }] of seen) if (member && !excluded.has(key)) result.push(member);
    return result.sort((a, b) => a.name.localeCompare(b.name) || a.fileName.localeCompare(b.fileName));
}

export function getActiveCollectionThemes(entries: readonly CollectionTheme[]): string[] {
    const installed = new Set(entries.filter(t => fileKey(t.fileName)).map(t => t.fileName));
    const active = new Set<string>();
    for (const file of Settings.enabledThemes) {
        if (installed.has(file)) active.add(file);
    }
    return [...active];
}

/**
 * true = selected state applied (or already correct), false = invalid/stale,
 * unavailable, or superseded by a newer explicit selection. An omitted file
 * means "none of this collection"; it never means "reset all themes".
 */
export async function setCollectionTheme(entries: readonly CollectionTheme[], file?: string): Promise<boolean> {
    if (file !== undefined && (!fileKey(file) || !entries.some(it => it.fileName === file))) return false;
    const choice = ++lastChoice;
    try {
        // Reconfirm ownership/availability on this one click. The menu may
        // have been open while the user changed a filename or its author.
        const current = await getCollectionThemes();
        if (choice !== lastChoice || (file !== undefined && !current.some(it => it.fileName === file))) return false;
        const members = new Set(current.map(t => t.fileName));
        const folded = new Set(current.map(t => fileKey(t.fileName)!));
        const enabled = Settings.enabledThemes;
        // Activation modes are keyed by the exact native filename. On Windows,
        // a stale case alias can load the same stylesheet with a different mode.
        // Never silently normalize it, remove it or load a second copy.
        if (enabled.some(item => {
            const key = fileKey(item);
            return !!key && folded.has(key) && !members.has(item);
        })) return false;
        const next: string[] = [];
        const keepSlot = file !== undefined && enabled.includes(file);
        let inserted = false;
        for (const item of enabled) {
            if (!members.has(item)) {
                next.push(item);
            } else if (file !== undefined && !inserted && (!keepSlot || item === file)) {
                // An already enabled target must stay before/after the same
                // unrelated themes. A new target can use the first owned slot.
                next.push(file); inserted = true;
            }
        }
        if (file !== undefined && !inserted) next.push(file);
        if (next.length !== enabled.length || next.some((item, index) => item !== enabled[index])) {
            // One assignment, like the native Themes tab. Equicord owns
            // persistence/reapplication and separately evaluates activation modes.
            Settings.enabledThemes = next;
        }
        return true;
    } catch {
        return false;
    }
}
