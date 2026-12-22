import { AccessibilityStore, ChannelSectionStore, EmojiUtils, FluxDispatcher, SelectedChannelStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

const rowSelector = "li.messageListItem_SY_P2T";
const viewportSelector = ".messagesWrapper_8AE1Qq .scroller_8AE1Qq, .messagesWrapper_UU236g .scroller_UU236g";
const listSelector = ".reactions_UNkajC,.reactions_MmKct8";
const chipSelector = ".reaction_UNkajC,.reaction_MmKct8";
const innerSelector = ".reactionInner_UNkajC,.reactionInner_MmKct8";
const countSelector = ".reactionCount_UNkajC,.reactionCount_MmKct8";
const burstSelector = ".burstGlow_UNkajC,.burstGlow_MmKct8";
const pressedSelector = ".reactionMe_UNkajC,.reactionMe_MmKct8";
const pickSelector = ".reactionBtn_UNkajC,.reactionBtn_MmKct8";
const events = ["MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE", "MESSAGE_REACTION_REMOVE_EMOJI", "MESSAGE_REACTION_REMOVE_ALL"] as const;
const nativeRouteQuiet = 235;
const waitMs = 270;
const maxRows = 36;
const maxPending = 14;
const maxParts = 20;
const maxPerFrame = 10;

type ReactionEvent = {
    type?: unknown;
    channelId?: unknown;
    channel_id?: unknown;
    messageId?: unknown;
    message_id?: unknown;
    reactionType?: unknown;
    emoji?: { id?: unknown; name?: unknown; };
};
type Relative = { x: number; y: number; };
type Chip = {
    node: HTMLElement;
    count?: HTMLElement;
    value?: number;
    pressed: boolean;
    keys: string[];
    point?: Relative;
    burst: boolean;
};
type State = { row: HTMLElement; group?: HTMLElement; chips: Map<string, Chip>; };
type Hint = { keys: string[]; add: boolean; remove: boolean; };
type Ticket = {
    row: HTMLElement;
    channel: string;
    id: string;
    before: State;
    hints: Map<string, Hint>;
    removeAll: boolean;
    began: number;
};
type Layer = { node: HTMLElement; row: HTMLElement; frames: Keyframe[]; duration: number; priority: number; };
type Live = { row: HTMLElement; effect: Animation; };
const pending = new Map<string, Ticket>();
const baselines = new Map<string, State>();
const live = new Map<HTMLElement, Live>();
let dispatcher: typeof FluxDispatcher | undefined;
let systemMotion: MediaQueryList | undefined;
let observed: MutationObserver | undefined;
let watchedRows = new WeakSet<HTMLElement>();
const dirtyRows = new Set<HTMLElement>();
let rAF: number | undefined;
let expiry: number | undefined;
let seedTimer: number | undefined;
let primary: string | undefined;
let sidebar: string | undefined;
let quietUntil = 0;

function validId(id: unknown): id is string {
    return typeof id === "string" && /^\d{17,20}$/.test(id);
}

function reduced() {
    return systemMotion?.matches === true || AccessibilityStore?.useReducedMotion === true
        || document.documentElement.classList.contains("reduce-motion");
}

function inView(channel: string) {
    return primary === channel || sidebar === channel;
}

function identity(row: HTMLElement) {
    return /^chat-messages-(\d{17,20})-(\d{17,20})$/.exec(row.id);
}

function normalizedEmoji(value: string) {
    const glyph = value.replace(/[\uFE0E\uFE0F]/g, "");
    return glyph.length <= 48 && /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(glyph)
        ? "unicode:" + glyph
        : undefined;
}

function imageIdentity(value: string) {
    if (!value) return;
    try {
        const { protocol, hostname, pathname } = new URL(value, location.href);
        if (protocol !== "https:" && protocol !== "http:") return;
        const custom = /^\/emojis\/(\d{17,20})\.[a-z0-9]+$/i.exec(pathname);
        if (custom && /^(?:cdn\.discordapp\.com|media\.discordapp\.net|discord\.com)$/i.test(hostname)) return "custom:" + custom[1];
        const native = /^\/assets\/([\w.-]+\.(?:png|svg|webp))$/i.exec(pathname);
        if (native) return "asset:" + native[1];
    } catch { }
}

function keysOf(emoji: ReactionEvent["emoji"]) {
    if (validId(emoji?.id)) return ["custom:" + emoji.id];
    const name = emoji?.name;
    if (typeof name !== "string" || name.length > 48 || !name) return [];
    const key = normalizedEmoji(name);
    let asset: string | undefined;
    // The native helper maps this one emoji to its display URI. It does not
    // fetch or inspect the image and the URI is not stored.
    try {
        const uri = EmojiUtils?.getURL(name);
        if (typeof uri === "string") asset = imageIdentity(uri);
    } catch { }
    return [key, asset].filter((x): x is string => !!x);
}

function chipKeys(chip: HTMLElement) {
    const set = new Set<string>();
    for (const img of chip.querySelectorAll("img")) {
        const key = imageIdentity(img.currentSrc || img.getAttribute("src") || "");
        const glyph = normalizedEmoji(img.alt);
        if (key) set.add(key);
        if (glyph) set.add(glyph);
    }
    for (const text of chip.querySelectorAll(".emoji-text")) {
        const glyph = normalizedEmoji(text.textContent ?? "");
        if (glyph) set.add(glyph);
    }
    return [...set].sort();
}

function readValue(count: HTMLElement | null) {
    if (!count) return;
    // Native AnimatedNumber renders [hidden spacer, previous, current]
    // during its roll; the last child is the new count, not the combined text.
    const value = (count.lastElementChild ?? count).textContent?.trim() ?? "";
    if (/^\d{1,9}$/.test(value)) return Number(value);
}

function overlaps(box: DOMRect, clip: DOMRect) {
    return box.width >= 3 && box.height >= 3
        && Math.min(window.innerWidth, clip.right, box.right) > Math.max(0, clip.left, box.left)
        && Math.min(window.innerHeight, clip.bottom, box.bottom) > Math.max(0, clip.top, box.top);
}

function isMessageEntering(row: HTMLElement, id: string) {
    const age = Date.now() - (Number(BigInt(id) >> 22n) + 1_420_070_400_000);
    if (age >= -500 && age < 480) return true;
    // Only the native message/author layers that Glide may be animating,
    // never the reaction list or count's own native rolling animation.
    const targets = row.querySelectorAll<HTMLElement>(".message_SY_P2T,.header_2i8Bfm,img.avatar_2i8Bfm,"
        + `[id="message-content-${id}"],[id="message-username-${id}"]`);
    return Array.from(targets).some(node => node.getAnimations().some(a => a.playState === "running" || a.pending));
}

function visibleRow(row: HTMLElement, clips?: Map<HTMLElement, DOMRect>) {
    if (!row.isConnected || row.closest('[aria-hidden="true"],[role="dialog"]')) return;
    const scroller = row.closest<HTMLElement>(viewportSelector);
    if (!scroller) return;
    let clip = clips?.get(scroller);
    if (!clip) {
        clip = scroller.getBoundingClientRect();
        clips?.set(scroller, clip);
    }
    if (overlaps(row.getBoundingClientRect(), clip)) return clip;
}

function read(row: HTMLElement, id: string, clip: DOMRect, geometry: boolean): State | undefined {
    const group = row.querySelector<HTMLElement>(`[id="message-reactions-${id}"]`) ?? undefined;
    if (group && !group.matches(listSelector)) return;
    const chips = new Map<string, Chip>();
    const seen = new Set<string>();
    let visited = 0;
    for (const node of group?.querySelectorAll<HTMLElement>(chipSelector) ?? []) {
        if (++visited > 32 || chips.size >= 24) break;
        if (node.closest(listSelector) !== group) continue;
        const keys = chipKeys(node);
        if (!keys.length) continue;
        const burst = !!node.querySelector(burstSelector);
        const key = (burst ? "burst:" : "normal:") + keys[0];
        if (seen.has(key)) { chips.delete(key); continue; }
        seen.add(key);
        const count = node.querySelector<HTMLElement>(countSelector);
        const inner = node.matches(innerSelector) ? node : node.querySelector<HTMLElement>(innerSelector);
        const pressed = inner?.getAttribute("aria-pressed") === "true" || node.matches(pressedSelector);
        chips.set(key, { node, count: count ?? undefined, value: readValue(count), pressed, keys, burst });
    }
    const state = { row, group, chips };
    if (geometry) measure(state, clip);
    return state;
}

function measure(state: State, clip: DOMRect, only?: Set<string>) {
    const group = state.group?.getBoundingClientRect();
    if (!group) return;
    for (const [key, chip] of state.chips) {
        if (chip.burst || only && !only.has(key)) continue;
        const box = chip.node.getBoundingClientRect();
        chip.point = overlaps(box, clip) ? { x: box.x - group.x, y: box.y - group.y } : undefined;
    }
}

function cache(key: string, state: State) {
    baselines.delete(key);
    baselines.set(key, state);
    if (baselines.size > maxRows) baselines.delete(baselines.keys().next().value!);
}

function seed() {
    seedTimer = undefined;
    if (reduced() || document.hidden) return;
    // The native message list is ordered vertically. Bypass offscreen
    // history in logarithmic reads; fall back if themed rows have no box.
    const lowQuality = document.documentElement.hasAttribute("data-glide-economy");
    const busy = new Set([...live.values()].map(({ row }) => row));
    let visible = 0;
    for (const viewport of document.querySelectorAll<HTMLElement>(viewportSelector)) {
        const clip = viewport.getBoundingClientRect();
        if (clip.height <= 3 || clip.bottom <= 0 || clip.top >= innerHeight) continue;
        const rows = viewport.querySelectorAll<HTMLElement>(rowSelector);
        let first = 0, end = rows.length;
        while (first < end) {
            const mid = (first + end) >> 1;
            const box = rows[mid].getBoundingClientRect();
            if (!box.height) { first = 0; break; }
            if (box.bottom <= Math.max(clip.top, 0)) first = mid + 1;
            else end = mid;
        }
        for (let i = first; i < rows.length; i++) {
            const row = rows[i];
            const ids = identity(row);
            if (!ids || !inView(ids[1]) || busy.has(row) || pending.has(row.id) || row.closest('[aria-hidden="true"],[role="dialog"]')) continue;
            const box = row.getBoundingClientRect();
            if (box.height && box.top >= Math.min(clip.bottom, innerHeight)) break;
            if (!overlaps(box, clip)) continue;
            const state = read(row, ids[2], clip, !lowQuality);
            if (state) cache(row.id, state);
            if (++visible === (lowQuality ? 8 : maxRows)) return;
        }
    }
}

function planSeed(delay: number) {
    if (seedTimer !== undefined) window.clearTimeout(seedTimer);
    seedTimer = window.setTimeout(seed, delay);
}

function releaseWatch() {
    observed?.disconnect();
    observed = undefined;
    watchedRows = new WeakSet();
    dirtyRows.clear();
    if (rAF !== undefined) window.cancelAnimationFrame(rAF);
    if (expiry !== undefined) window.clearTimeout(expiry);
    rAF = expiry = undefined;
}

function cancel(node: HTMLElement, flight: Live) {
    live.delete(node);
    flight.effect.cancel();
}

function clearWork() {
    releaseWatch();
    pending.clear();
    baselines.clear();
    for (const [node, flight] of live) cancel(node, flight);
    if (seedTimer !== undefined) window.clearTimeout(seedTimer);
    seedTimer = undefined;
}

function routeChanged() {
    const selected = SelectedChannelStore?.getCurrentlySelectedChannelId() ?? SelectedChannelStore?.getChannelId();
    const main = validId(selected) ? selected : undefined;
    const side = main && ChannelSectionStore?.getCurrentSidebarChannelId(main);
    const pane = validId(side) && side !== main ? side : undefined;
    if (main === primary && pane === sidebar) return;
    clearWork();
    primary = main;
    sidebar = pane;
    quietUntil = performance.now() + nativeRouteQuiet;
    if (primary) planSeed(nativeRouteQuiet);
}

function schedule() {
    if (rAF === undefined) rAF = window.requestAnimationFrame(flush);
}

function reactionChanges(records: MutationRecord[]) {
    let hasWork = false;
    for (const record of records) {
        const target = record.target instanceof HTMLElement ? record.target : record.target.parentElement;
        const row = target?.closest<HTMLElement>(rowSelector);
        if (!row || pending.get(row.id)?.row !== row || dirtyRows.has(row)) continue;
        if (!target?.closest(listSelector) && (record.type !== "childList"
            || ![...record.addedNodes, ...record.removedNodes].some(n => n instanceof HTMLElement
                && (n.matches(listSelector) || n.querySelector(listSelector))))) continue;
        dirtyRows.add(row);
        hasWork = true;
    }
    if (hasWork) schedule();
}

function watch(row: HTMLElement) {
    observed ??= new MutationObserver(reactionChanges);
    // Only a real Flux reaction opens this short watch. Ignore message
    // churn, while catching both digit nodes and newly created reaction lists.
    if (!watchedRows.has(row)) {
        watchedRows.add(row);
        observed.observe(row, { subtree: true, childList: true, characterData: true,
            attributes: true, attributeFilter: ["aria-pressed", "class", "src"] });
    }
    dirtyRows.add(row);
    if (expiry === undefined) expiry = window.setTimeout(() => {
        expiry = undefined;
        schedule();
    }, waitMs);
    schedule();
}

function react(event: ReactionEvent) {
    if (!dispatcher || reduced() || document.hidden) return;
    const action = event.type;
    const removeAll = action === "MESSAGE_REACTION_REMOVE_ALL";
    const remove = removeAll || action === "MESSAGE_REACTION_REMOVE" || action === "MESSAGE_REACTION_REMOVE_EMOJI";
    const add = action === "MESSAGE_REACTION_ADD";
    if ((!remove && !add) || (event.reactionType != null && event.reactionType !== 0)) return;

    const channel = event.channelId ?? event.channel_id, id = event.messageId ?? event.message_id;
    if (!validId(channel) || !validId(id)) return;
    routeChanged();
    const now = performance.now();
    if (!inView(channel) || now < quietUntil) return;
    const keys = removeAll ? [] : keysOf(event.emoji);
    if (!removeAll && !keys.length) return;
    const row = document.getElementById(`chat-messages-${channel}-${id}`);
    const clip = row?.matches(rowSelector) && visibleRow(row);
    if (!row || !clip || isMessageEntering(row, id)) return;
    let ticket = pending.get(row.id);
    if (!ticket || ticket.row !== row) {
        if (pending.size >= maxPending) {
            const first = pending.values().next().value!;
            dirtyRows.delete(first.row);
            pending.delete(first.row.id);
        }
        const remembered = baselines.get(row.id);
        const before = remembered?.row === row ? remembered : read(row, id, clip, !isGlideEconomy());
        if (!before) return;
        ticket = { row, channel, id, before, hints: new Map(), removeAll: false, began: now };
        pending.set(row.id, ticket);
    }
    if (removeAll) ticket.removeAll = true;
    else if (ticket.hints.size < 18 || ticket.hints.has(keys[0])) {
        const old = ticket.hints.get(keys[0]);
        ticket.hints.set(keys[0], { keys, add: add || !!old?.add, remove: remove || !!old?.remove });
    }
    watch(row);
}

function capture(event: MouseEvent | KeyboardEvent) {
    if (reduced() || event.defaultPrevented || !(event.target instanceof Element)) return;
    if ("button" in event ? event.button !== 0 : event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
    if (!event.target.closest(chipSelector + "," + pickSelector)) return;
    const row = event.target.closest<HTMLElement>(rowSelector);
    const ids = row && identity(row);
    const clip = row && ids && inView(ids[1]) && visibleRow(row);
    if (!row || !ids || !clip || pending.has(row.id) || [...live.values()].some(entry => entry.row === row)) return;
    // Capture only before native activation, without cancelling the event,
    // changing focus, interacting with the picker, or sending a reaction.
    const state = read(row, ids[2], clip, !isGlideEconomy());
    if (state) cache(row.id, state);
}

function found(state: State, hint: Hint) {
    let pick: string | undefined;
    for (const [key, chip] of state.chips) {
        if (chip.burst || !hint.keys.some(value => chip.keys.includes(value))) continue;
        if (pick) return;
        pick = key;
    }
    return pick;
}

function changedKeys(ticket: Ticket, next: State) {
    const changed = new Set<string>();
    let removed = false;
    for (const hint of ticket.hints.values()) {
        const beforeKey = found(ticket.before, hint), afterKey = found(next, hint);
        const previous = beforeKey && ticket.before.chips.get(beforeKey);
        const now = afterKey && next.chips.get(afterKey);
        if (now && afterKey && (!previous ? hint.add : previous.pressed !== now.pressed
            || (previous.value !== undefined && now.value !== undefined && previous.value !== now.value))) {
            changed.add(afterKey);
        } else if (previous && !now && hint.remove) removed = true;
    }
    if (ticket.removeAll && ticket.before.chips.size > next.chips.size) removed = true;
    return { changed, removed };
}

function geometryBusy(node: HTMLElement) {
    // The native button also animates background/border colors on a press.
    // These can run together; only an existing geometric motion conflicts.
    return node.getAnimations().some(({ effect }) => effect instanceof KeyframeEffect
        && effect.getKeyframes().some(frame => frame.transform != null || frame.translate != null || frame.scale != null));
}

function plan(ticket: Ticket, next: State, clip: DOMRect, changed: Set<string>, removed: boolean, economy: boolean): Layer[] {
    const { row } = next;
    const retarget = new Map<HTMLElement, { point?: Relative; scale: number; }>();
    let oldGroup: DOMRect | undefined;
    for (const [node, entry] of live) {
        if (entry.row !== row) continue;
        const box = !economy && node.matches(chipSelector) ? node.getBoundingClientRect() : undefined;
        if (box && !oldGroup) oldGroup = next.group?.getBoundingClientRect();
        const scale = Number.parseFloat(window.getComputedStyle(node).scale);
        retarget.set(node, {
            point: oldGroup && box ? { x: box.x - oldGroup.x, y: box.y - oldGroup.y } : undefined,
            scale: Number.isFinite(scale) && scale >= .83 && scale <= 1.17 ? scale : 1
        });
        cancel(node, entry);
    }
    // The DOM identity and native digits are unchanged by cancelling only
    // our transforms. Never walk and parse all the same emoji nodes twice.
    measure(next, clip, economy ? changed : undefined);
    cache(row.id, next);
    const crowd = economy || changed.size >= 4 || pending.size >= 4 || live.size >= 8;
    const duration = getMotionDuration(crowd ? 135 : 205);
    const layers: Layer[] = [];
    for (const [key, current] of next.chips) {
        const { node, count, point } = current;
        if (!point || current.burst || typeof node.animate !== "function") continue;
        const before = ticket.before.chips.get(key);
        const moving = retarget.get(node);
        const old = moving?.point ?? before?.point;
        const dx = old ? old.x - point.x : 0, dy = old ? old.y - point.y : 0;
        const slide = !economy && (removed || changed.size > 0) && Math.hypot(dx, dy) >= 1
            && Math.abs(dx) <= 165 && Math.abs(dy) <= 45;
        const bounce = changed.has(key);
        const start = moving?.scale ?? (bounce ? before ? .954 : .882 : 1);
        if (!slide && !bounce && start === 1) continue;
        if (geometryBusy(node)) continue;
        const style = window.getComputedStyle(node);
        if (style.visibility !== "visible" || style.translate !== "none" || !["none", "1"].includes(style.scale)) continue;
        const translate = slide ? `${dx}px ${dy}px` : "0px 0px";
        const stop = "0px 0px";
        const kick = crowd ? 1.034 : before ? 1.055 : 1.071;
        const frames: Keyframe[] = bounce ? [
            { offset: 0, translate, scale: String(start) },
            { offset: .47, translate: "0px 0px", scale: String(kick) },
            { offset: .76, translate: stop, scale: ".993" },
            { offset: 1, translate: stop, scale: "1" }
        ] : [{ translate, scale: String(start) }, { translate: stop, scale: "1" }];
        layers.push({ node, row, frames, duration, priority: bounce ? 0 : 2 });
        if (bounce && before && count && current.value !== undefined && before.value !== current.value
            && !crowd && typeof count.animate === "function" && !geometryBusy(count)) {
            layers.push({ node: count, row, duration, priority: 1, frames: [
                { offset: 0, scale: String(retarget.get(count)?.scale ?? .966) },
                { offset: .46, scale: "1.077" },
                { offset: 1, scale: "1" }
            ] });
        }
    }
    return layers;
}

function flush() {
    rAF = undefined;
    if (!dispatcher || reduced() || document.hidden) return clearWork();
    routeChanged();
    const now = performance.now();
    const economy = dirtyRows.size > 0 && isGlideEconomy();
    const layers: Layer[] = [];
    const clips = new Map<HTMLElement, DOMRect>();
    for (const [id, ticket] of pending) {
        if (!inView(ticket.channel) || now - ticket.began >= waitMs || !ticket.row.isConnected) {
            dirtyRows.delete(ticket.row);
            pending.delete(id);
            continue;
        }
        if (!dirtyRows.delete(ticket.row)) continue;
        const clip = visibleRow(ticket.row, clips);
        if (!clip || isMessageEntering(ticket.row, ticket.id)) { pending.delete(id); continue; }
        const next = read(ticket.row, ticket.id, clip, false);
        if (!next) continue;
        const { changed, removed } = changedKeys(ticket, next);
        // ACKs, duplicate events, and delayed rendering don't restart an
        // animation. Wait for a real change in this exact native chip state.
        if (!changed.size && !removed) continue;
        pending.delete(id);
        layers.push(...plan(ticket, next, clip, changed, removed, economy));
    }
    const sameStart = document.timeline.currentTime;
    layers.sort((a, b) => a.priority - b.priority);
    for (const { node, row, frames, duration } of layers.slice(0, Math.min(economy ? 5 : maxPerFrame, Math.max(0, (economy ? 8 : maxParts) - live.size)))) {
        if (!node.isConnected) continue;
        try {
            const effect = node.animate(frames, { duration, easing: "cubic-bezier(.27,.57,.3,1)" });
            live.set(node, { row, effect });
            if (typeof sameStart === "number") effect.startTime = sameStart;
            const stop = () => { if (live.get(node)?.effect === effect) live.delete(node); };
            void effect.finished.then(stop, stop);
        } catch { }
    }
    if (!pending.size) releaseWatch();
    else if (expiry === undefined) expiry = window.setTimeout(() => {
        expiry = undefined;
        schedule();
    }, Math.max(1, Math.min(...[...pending.values()].map(t => t.began + waitMs - performance.now()))));
}

function scroll(event: Event) {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(viewportSelector)) return;
    if (!reduced() && !document.hidden && !document.documentElement.hasAttribute("data-glide-economy")) planSeed(110);
}

function preference() {
    if (reduced() || document.hidden) clearWork();
    else if (primary) planSeed(120);
}

function viewportChanged() {
    clearWork();
    if (!reduced() && primary) planSeed(130);
}

function signOut() {
    clearWork();
    primary = sidebar = undefined;
    quietUntil = 0;
}

export function startReactionMotion() {
    if (dispatcher || !FluxDispatcher) return;
    dispatcher = FluxDispatcher;
    systemMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    systemMotion.addEventListener("change", preference);
    AccessibilityStore?.addChangeListener(preference);
    SelectedChannelStore?.addChangeListener(routeChanged);
    ChannelSectionStore?.addChangeListener(routeChanged);
    for (const event of events) dispatcher.subscribe(event, react);
    dispatcher.subscribe("LOGOUT", signOut);
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
    document.addEventListener("scroll", scroll, { capture: true, passive: true });
    document.addEventListener("visibilitychange", preference);
    window.addEventListener("resize", viewportChanged);
    routeChanged();
}

export function stopReactionMotion() {
    for (const event of events) dispatcher?.unsubscribe(event, react);
    dispatcher?.unsubscribe("LOGOUT", signOut);
    dispatcher = undefined;
    systemMotion?.removeEventListener("change", preference);
    systemMotion = undefined;
    AccessibilityStore?.removeChangeListener(preference);
    SelectedChannelStore?.removeChangeListener(routeChanged);
    ChannelSectionStore?.removeChangeListener(routeChanged);
    document.removeEventListener("click", capture, true);
    document.removeEventListener("keydown", capture, true);
    document.removeEventListener("scroll", scroll, true);
    document.removeEventListener("visibilitychange", preference);
    window.removeEventListener("resize", viewportChanged);
    primary = sidebar = undefined;
    quietUntil = 0;
    clearWork();
}
