import {
    AccessibilityStore, ApplicationStreamingStore, ChannelStore, FluxDispatcher, PermissionsBits, PermissionStore,
    RTCConnectionStore, SelectedChannelStore, SelectedGuildStore
} from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

const panelSelector = ".wrapper_9U6LUN .container_9U6LUN:not(.otherDeviceContainer_9U6LUN)";
const rtc = ".rtcConnectionStatusWrapper_4LJE6I";
const status = ".rtcConnectionStatusLabel_4LJE6I";
const rail = ".scroller_7FtMGA.voiceUsers_9U6LUN .voiceUsers_7FtMGA";
const mini = ".avatarContainer_7FtMGA";
const miniArt = ".avatar_7FtMGA";
const side = ".scroller_ysO7Gy";
const sideUser = ".voiceUser_YUoOxm";
const sideList = ".list_YUoOxm";
const sideArt = ".avatar_YUoOxm";
const live = ".badgeWrapper_wE-IXX";
const guards = "[data-glide-room-travel-avatar], [data-glide-category-glyph]";
const hidden = "[role='dialog'], [data-popout-root], [aria-hidden='true']";
const snowflake = /^\d{17,20}$/;
const event = "VOICE_STATE_UPDATES";
const easing = "cubic-bezier(.20,.71,.24,1)";

type Phase = "connected" | "connecting" | "error";
type Avatar = { node: HTMLElement; id?: string; rect: DOMRect; };
type Panel = {
    root: HTMLElement;
    channel: string;
    label?: HTMLElement;
    phase?: Phase;
    group?: HTMLElement;
    packed?: boolean;
    avatars: Avatar[];
    view: DOMRect;
};
type Update = { userId?: string; channelId?: string | null; oldChannelId?: string | null; };
type Request = { before: Panel; added: Set<string>; removed: Set<string>; expires: number; };
type Live = { row: HTMLElement; badge?: HTMLElement; streaming: boolean; };
type Track = { value: Animation; area: "avatars" | "status" | "badge"; };

let active = false;
let media: MediaQueryList | undefined;
let mount: MutationObserver | undefined;
let panelWatch: MutationObserver | undefined;
let sidebarWatch: MutationObserver | undefined;
let panelRoot: HTMLElement | undefined;
let sidebar: HTMLElement | undefined;
let panel: Panel | undefined;
let recent: { panel: Panel; expires: number; } | undefined;
let request: Request | undefined;
let retired: number | undefined;
let requestTimer: number | undefined;
let sidebarIdle: number | undefined;
let badgeTimer: number | undefined;
let frame: number | undefined;
let lastReduced = false;
let panelDirty = false;
let sidebarDirty = false;
let guild: string | null | undefined;
const tracks = new Map<Element, Track>();
const settled = new WeakMap<HTMLElement, DOMRect>();
const echoes = new Set<HTMLElement>();
const previousLive = new Map<string, Live>();
const started = new Map<string, number>();

function reduced() {
    return media?.matches === true || AccessibilityStore?.useReducedMotion === true
        || document.documentElement.classList.contains("reduce-motion");
}

function id(value: unknown): string | undefined {
    return typeof value === "string" && snowflake.test(value) ? value : undefined;
}

function connected() {
    return id(SelectedChannelStore?.getVoiceChannelId?.()) ?? id(RTCConnectionStore?.getChannelId?.());
}

function avatarId(node: HTMLElement, art?: HTMLElement) {
    const marked = id(node.dataset.userId) ?? id(node.dataset.userid) ?? id(art?.dataset.userId);
    if (marked || !art) return marked;
    const url = art.style.backgroundImage;
    return /\/(?:guilds\/\d{17,20}\/users\/(\d{17,20})\/avatars|avatars\/(\d{17,20}))\//.exec(url)?.slice(1).find(Boolean);
}

function viewOf(root: HTMLElement) {
    const r = root.getBoundingClientRect();
    const x = Math.max(0, r.left + root.clientLeft), y = Math.max(0, r.top + root.clientTop);
    return new DOMRect(x, y, Math.max(0, Math.min(window.innerWidth, r.right, x + root.clientWidth) - x),
        Math.max(0, Math.min(window.innerHeight, r.bottom, y + root.clientHeight) - y));
}

function visible(rect: DOMRect, viewport: DOMRect) {
    return rect.width >= 5 && rect.height >= 5 && rect.x < viewport.right && rect.right > viewport.left
        && rect.y < viewport.bottom && rect.bottom > viewport.top;
}

function phaseOf(label: HTMLElement | undefined): Phase | undefined {
    if (label?.classList.contains("rtcConnectionStatusConnected_4LJE6I")) return "connected";
    if (label?.classList.contains("rtcConnectionStatusConnecting_4LJE6I")) return "connecting";
    if (label?.classList.contains("rtcConnectionStatusError_4LJE6I")) return "error";
}

function readPanel(): Panel | undefined {
    if (!panelRoot?.isConnected || panelRoot.closest(hidden)) return;
    const wrapper = panelRoot.querySelector<HTMLElement>(rtc);
    const link = wrapper?.querySelector<HTMLAnchorElement>("a[href^='/channels/']:has(.channel_9U6LUN)");
    const channel = /^\/channels\/(?:@me|\d{17,20})\/(\d{17,20})(?:\/|$)/.exec(link?.getAttribute("href") ?? "")?.[1];
    const current = connected();
    if (!channel || current && current !== channel) return;
    const label = wrapper?.querySelector<HTMLElement>(status) ?? undefined;
    const view = viewOf(panelRoot);
    if (view.width < 36 || view.height < 18) return;
    const group = current ? panelRoot.querySelector<HTMLElement>(rail) ?? undefined : undefined;
    const clip = group?.closest<HTMLElement>(".scroller_7FtMGA");
    const viewport = clip ? viewOf(clip) : view;
    const avatars: Avatar[] = [];
    if (group) {
        for (const node of [...group.querySelectorAll<HTMLElement>(mini)].slice(0, 18)) {
            const rect = settled.get(node) ?? node.getBoundingClientRect();
            if (node.closest(hidden) || !visible(rect, viewport)) continue;
            const art = node.querySelector<HTMLElement>(miniArt) ?? undefined;
            if (art) avatars.push({ node, rect, id: avatarId(node, art) });
        }
    }
    return { root: panelRoot, channel, label, phase: phaseOf(label), group, packed: group?.classList.contains("collapsed_7FtMGA"),
        avatars, view };
}

function forgetRequest() {
    request = undefined;
    if (requestTimer !== undefined) window.clearTimeout(requestTimer);
    requestTimer = undefined;
}

function forgetRecent() {
    recent = undefined;
    if (retired !== undefined) window.clearTimeout(retired);
    retired = undefined;
}

function halt(area?: Track["area"]) {
    for (const [node, track] of tracks) {
        if (area && track.area !== area) continue;
        track.value.cancel();
        if (node instanceof HTMLElement) settled.delete(node);
        tracks.delete(node);
    }
    if (!area || area === "avatars") {
        for (const echo of echoes) echo.remove();
        echoes.clear();
    }
}

function play(node: HTMLElement, options: KeyframeAnimationOptions, keyframes: Keyframe[], area: Track["area"], rect?: DOMRect) {
    if (tracks.size >= 24 && !tracks.has(node) || !node.isConnected) return;
    tracks.get(node)?.value.cancel();
    try {
        const value = node.animate(keyframes, { ...options, easing, fill: "backwards" });
        if (rect) settled.set(node, rect);
        const track = { value, area };
        tracks.set(node, track);
        void value.finished.catch(() => { }).then(() => {
            if (tracks.get(node) !== track) return;
            tracks.delete(node);
            settled.delete(node);
        });
    } catch { tracks.delete(node); settled.delete(node); }
}

function sameMember(a: Avatar, b: Avatar) {
    return a.node === b.node || !!a.id && a.id === b.id;
}

function changes(a: Panel, b: Panel) {
    return {
        gone: a.avatars.filter(item => !b.avatars.some(next => sameMember(item, next))),
        newItems: b.avatars.filter(item => !a.avatars.some(prev => sameMember(item, prev)))
    };
}

function eligible(before: Panel, next: Panel) {
    return before.root === next.root && before.channel === next.channel && Math.abs(before.view.width - next.view.width) < 3
        && (before.packed === undefined || next.packed === undefined || before.packed === next.packed);
}

function exitRings(old: Avatar[], next: Panel) {
    const view = next.view;
    const inBounds = old.filter(person => visible(person.rect, view)).slice(0, Math.max(0, Math.min(4, 24 - tracks.size)));
    if (!inBounds.length) return;
    const layer = document.createElement("div");
    layer.className = "vc-glide-voice-exit";
    layer.inert = true;
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, { position: "fixed", zIndex: "991", pointerEvents: "none", overflow: "hidden",
        left: view.left + "px", top: view.top + "px", width: view.width + "px", height: view.height + "px" });
    document.body.append(layer);
    echoes.add(layer);
    const duration = getMotionDuration(138);
    const flights = inBounds.map((person, i) => {
        const mark = document.createElement("span");
        const r = person.rect;
        Object.assign(mark.style, {
            position: "absolute", left: r.left - view.left + "px", top: r.top - view.top + "px",
            width: r.width + "px", height: r.height + "px", borderRadius: "50%", boxSizing: "border-box",
            border: "1px solid var(--text-subtle)", opacity: ".36"
        });
        layer.append(mark);
        const anim = mark.animate([{ scale: ".95", opacity: .36 }, { translate: "0 -5px", scale: ".54", opacity: 0 }],
            { duration, delay: Math.min(i, 2) * getMotionDuration(9), easing, fill: "both" });
        tracks.set(mark, { value: anim, area: "avatars" });
        return { anim, mark };
    });
    void Promise.allSettled(flights.map(item => item.anim.finished)).then(() => {
        for (const { anim, mark } of flights) {
            if (tracks.get(mark)?.value === anim) tracks.delete(mark);
            anim.cancel();
        }
        echoes.delete(layer);
        layer.remove();
    });
}

function settleRoster(next: Panel, work: Request) {
    if (!eligible(work.before, next) || performance.now() > work.expires || connected() !== next.channel) {
        forgetRequest();
        return;
    }
    const { gone, newItems } = changes(work.before, next);
    const confirmedGone = gone.filter(person => person.id ? work.removed.has(person.id)
        : gone.length === 1 && work.removed.size === 1);
    const confirmedNew = newItems.filter(person => person.id ? work.added.has(person.id)
        : newItems.length === 1 && work.added.size === 1);
    if (!confirmedGone.length && !confirmedNew.length) return;
    const pose = new Map(next.avatars.filter(person => tracks.has(person.node))
        .map(person => [person.node, person.node.getBoundingClientRect()]));
    halt("avatars");
    // Measuring after removing our temporary transforms keeps the native
    // positions stable even when another participant moves mid-flight.
    for (const person of next.avatars) person.rect = person.node.getBoundingClientRect();
    const step = getMotionDuration(10), duration = getMotionDuration(182);
    const enters = confirmedGone.length ? newItems : confirmedNew;
    for (const [index, person] of enters.slice(0, 7).entries()) {
        play(person.node, { duration, delay: Math.min(index, 4) * step }, [
            { translate: "0 5px", scale: ".73", opacity: 0 }, { scale: "1.07", opacity: .92, offset: .69 },
            { translate: "0 0", scale: "1", opacity: 1 }
        ], "avatars", person.rect);
    }
    for (const after of next.avatars) {
        const previous = work.before.avatars.find(person => sameMember(person, after));
        if (!previous || enters.includes(after)) continue;
        const old = pose.get(after.node) ?? previous.rect;
        const dx = old.x - after.rect.x, dy = old.y - after.rect.y;
        if (Math.hypot(dx, dy) > 1.1 && Math.hypot(dx, dy) < 120) {
            play(after.node, { duration }, [{ translate: dx + "px " + dy + "px" }, { translate: "0 0" }], "avatars", after.rect);
        }
    }
    exitRings(confirmedGone, next);
    forgetRequest();
    forgetRecent();
}

function syncPanel() {
    const next = readPanel(), old = panel;
    if (!next || old && (next.root !== old.root || next.channel !== old.channel)) {
        halt("avatars");
        halt("status");
        forgetRequest();
        forgetRecent();
        panel = next;
        return;
    }
    if (old?.phase && next.phase && next.phase !== old.phase && next.label && visible(next.label.getBoundingClientRect(), next.view)) {
        play(next.label, { duration: getMotionDuration(161) }, [
            { translate: "0 3px", opacity: .37 }, { translate: "0 -1px", opacity: .9, offset: .7 },
            { translate: "0 0", opacity: 1 }
        ], "status");
    }
    if (request) settleRoster(next, request);
    else if (old && eligible(old, next)) {
        const diff = changes(old, next);
        if (diff.gone.length || diff.newItems.length) {
            forgetRecent();
            recent = { panel: old, expires: performance.now() + 165 };
            retired = window.setTimeout(forgetRecent, 170);
        }
    }
    panel = next;
}

function onVoice({ voiceStates }: { voiceStates?: Update[]; }) {
    if (!active || reduced() || !Array.isArray(voiceStates) || voiceStates.length > 100) return;
    const channel = connected();
    if (!channel || !panel || panel.channel !== channel) return;
    const added = new Set<string>(), removed = new Set<string>();
    for (const state of voiceStates) {
        const user = id(state?.userId);
        if (!user || !(state.oldChannelId === null || id(state.oldChannelId))
            || !(state.channelId === null || id(state.channelId)) || state.oldChannelId === state.channelId) continue;
        if (state.channelId === channel) added.add(user);
        if (state.oldChannelId === channel) removed.add(user);
    }
    if (!added.size && !removed.size) return;
    const earlier = recent && recent.expires >= performance.now() && eligible(recent.panel, panel) ? recent.panel : undefined;
    const earlyDiff = earlier ? changes(earlier, panel) : undefined;
    const direct = !!earlyDiff && (earlyDiff.gone.some(person => person.id ? removed.has(person.id) : removed.size === 1 && earlyDiff.gone.length === 1)
        || earlyDiff.newItems.some(person => person.id ? added.has(person.id) : added.size === 1 && earlyDiff.newItems.length === 1));
    if (request && request.before.channel === channel && performance.now() <= request.expires) {
        for (const user of added) {
            if (!request.removed.delete(user)) request.added.add(user);
        }
        for (const user of removed) {
            if (!request.added.delete(user)) request.removed.add(user);
        }
    } else {
        request = { before: direct && earlier ? earlier : panel, added, removed, expires: performance.now() + 210 };
    }
    if (requestTimer !== undefined) window.clearTimeout(requestTimer);
    requestTimer = window.setTimeout(() => { syncPanel(); forgetRequest(); }, 215);
    queue(true, false);
}

function activeRows(root: HTMLElement, current: string, view: DOMRect) {
    const result = new Map<string, Live>();
    const duplicate = new Set<string>();
    const found = new Map<HTMLElement, string | undefined>();
    for (const row of root.querySelectorAll<HTMLElement>(sideUser)) {
        if (result.size >= 26) break;
        if (!visible(row.getBoundingClientRect(), view) || row.closest(hidden)) continue;
        const channelRow = row.closest(sideList)?.closest<HTMLElement>("li");
        if (!channelRow) continue;
        if (!found.has(channelRow)) {
            const control = channelRow.querySelector<HTMLElement>(".link_TNyK-N[data-list-item-id^='channels___']");
            const channel = /^channels___(\d{17,20})$/.exec(control?.dataset.listItemId ?? "")?.[1];
            const entry = channel && ChannelStore?.getChannel(channel);
            found.set(channelRow, entry && entry.guild_id === current && (entry.type === 2 || entry.type === 13)
                && PermissionStore?.can(PermissionsBits.VIEW_CHANNEL, entry) === true ? channel : undefined);
        }
        const channel = found.get(channelRow);
        const avatar = row.querySelector<HTMLElement>(sideArt) ?? undefined;
        const user = avatarId(row, avatar);
        if (!channel || !user) continue;
        const key = channel + "/" + user;
        if (duplicate.has(key)) continue;
        if (result.has(key)) {
            result.delete(key);
            duplicate.add(key);
            continue;
        }
        const shot = ApplicationStreamingStore?.getStreamForUser(user, current);
        const badge = row.querySelector<HTMLElement>(live) ?? undefined;
        result.set(key, { row, badge, streaming: shot?.channelId === channel });
    }
    return result;
}

function syncBadges() {
    if (!sidebar?.isConnected || sidebarIdle !== undefined || !guild) return;
    const when = performance.now(), view = viewOf(sidebar), next = activeRows(sidebar, guild, view);
    for (const [key, record] of next) {
        const old = previousLive.get(key);
        if (old && !old.streaming && record.streaming) started.set(key, when + 195);
        if (!record.streaming) started.delete(key);
        const expires = started.get(key);
        if (!expires || expires < when || !record.badge || !visible(record.badge.getBoundingClientRect(), view)) continue;
        started.delete(key);
        if (record.row.querySelector("[data-glide-room-travel-avatar]") || sidebar.querySelector(guards)) continue;
        const compact = getMotionDuration(140);
        play(record.badge, { duration: compact }, [
            { opacity: .45, scale: ".77" }, { opacity: .98, scale: "1.10", offset: .65 }, { opacity: 1, scale: "1" }
        ], "badge");
    }
    for (const [key, until] of started) if (until < when || !next.has(key)) started.delete(key);
    previousLive.clear();
    for (const [key, value] of next) previousLive.set(key, value);
    if (started.size && badgeTimer === undefined) badgeTimer = window.setTimeout(() => {
        badgeTimer = undefined;
        for (const [key, until] of started) if (until <= performance.now()) started.delete(key);
        if (started.size) queue(false, true);
    }, 199);
}

function queue(chrome: boolean, badge: boolean) {
    panelDirty ||= chrome;
    sidebarDirty ||= badge;
    if (!active || reduced() || frame !== undefined) return;
    frame = window.requestAnimationFrame(() => {
        frame = undefined;
        const chrome = panelDirty, badge = sidebarDirty;
        panelDirty = sidebarDirty = false;
        if (chrome) syncPanel();
        if (badge) syncBadges();
    });
}

function containsNative(records: MutationRecord[], selector: string) {
    return records.some(record => [...record.addedNodes, ...record.removedNodes]
        .some(node => node instanceof Element && (node.matches(selector) || !!node.querySelector(selector))));
}

function watchShells(wrapper?: HTMLElement, list?: HTMLElement) {
    if (!mount) return;
    mount.disconnect();
    const app = document.getElementById("app-mount");
    if (!app) return;
    // Once mounted, the real panel and scroller have dedicated observers. Observe only
    // their direct ancestors for replacement; chat messages and Slate edits no longer reach mount.
    const areas = new Map<Element, boolean>();
    const remember = (el: Element, deep = false) => areas.set(el, deep || areas.get(el) === true);
    for (const [node, selector] of [[wrapper, ".panels_pog62O"], [list, ".sidebarList_pog62O"]] as const) {
        const scope = node?.closest(selector) ?? app.querySelector(selector);
        const anchor = node ?? scope;
        if (!anchor) continue;
        if (!node && scope) remember(scope, true); // e.g. a call can appear inside the empty native panel.
        for (let p = anchor.parentElement; p && (p === app || app.contains(p)); p = p.parentElement) {
            remember(p);
            if (p === app) break;
        }
    }
    // Cold start before Discord's shell exists: narrow the initial discovery as soon as its shell mounts.
    if (!areas.size) remember(app, true); else remember(app);
    for (const [p, subtree] of areas) mount.observe(p, { childList: true, subtree });
}

function bind() {
    if (!active || reduced()) return;
    const current = SelectedGuildStore?.getGuildId();
    const roots = [...document.querySelectorAll<HTMLElement>(panelSelector)].filter(node => !node.closest(hidden) && !!node.querySelector(rtc));
    const wrapper = roots.length === 1 ? roots[0] : undefined;
    const list = current ? document.querySelector<HTMLElement>(side) ?? undefined : undefined;
    if (wrapper !== panelRoot) {
        panelWatch?.disconnect();
        panelRoot = wrapper;
        panel = undefined;
        halt("avatars");
        halt("status");
        forgetRecent();
        forgetRequest();
        if (wrapper) {
            panelWatch = new MutationObserver(records => {
                if (containsNative(records, mini + "," + rail + "," + status + "," + rtc)
                    || records.some(record => record.target instanceof Element
                        && (record.target.matches(status + "," + rail) || record.attributeName === "href" && !!record.target.closest(rtc)))) queue(true, false);
            });
            panelWatch.observe(wrapper, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "href"] });
        }
    }
    if (list !== sidebar || guild !== current) {
        sidebarWatch?.disconnect();
        sidebar?.removeEventListener("scroll", onSidebarScroll);
        halt("badge");
        previousLive.clear();
        started.clear();
        sidebar = list;
        guild = current;
        if (sidebar) {
            sidebar.addEventListener("scroll", onSidebarScroll, { passive: true });
            sidebarWatch = new MutationObserver(records => {
                if (containsNative(records, sideUser + "," + live)) queue(false, true);
            });
            sidebarWatch.observe(sidebar, { subtree: true, childList: true });
        }
    }
    watchShells(wrapper, list);
    queue(true, true);
}

function onSidebarScroll(event: Event) {
    if (event.target !== sidebar) return;
    halt("badge");
    previousLive.clear();
    started.clear();
    if (sidebarIdle !== undefined) window.clearTimeout(sidebarIdle);
    sidebarIdle = window.setTimeout(() => { sidebarIdle = undefined; queue(false, true); }, 75);
}

function onStream() {
    if (!sidebar || !guild) return;
    // Viewer-count and other same-stream updates don't take layout snapshots.
    for (const [key, record] of previousLive) {
        if (!record.row.isConnected || !sidebar.contains(record.row)) continue;
        const [channel, user] = key.split("/");
        if ((ApplicationStreamingStore?.getStreamForUser(user, guild)?.channelId === channel) !== record.streaming) {
            queue(false, true);
            return;
        }
    }
}

function onRoute() {
    if (panel?.channel !== connected() || guild !== SelectedGuildStore?.getGuildId()) bind();
}

function clear() {
    mount?.disconnect();
    sidebar?.removeEventListener("scroll", onSidebarScroll);
    panelWatch?.disconnect();
    sidebarWatch?.disconnect();
    panelWatch = sidebarWatch = undefined;
    panel = panelRoot = sidebar = undefined;
    guild = undefined;
    halt();
    forgetRecent();
    forgetRequest();
    previousLive.clear();
    started.clear();
    if (sidebarIdle !== undefined) window.clearTimeout(sidebarIdle);
    if (badgeTimer !== undefined) window.clearTimeout(badgeTimer);
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    sidebarIdle = badgeTimer = frame = undefined;
    panelDirty = sidebarDirty = false;
}

function onPreference() {
    const next = reduced();
    if (next === lastReduced) return;
    lastReduced = next;
    clear();
    bind();
}

export function startVoiceChromeMotion() {
    if (active) return;
    active = true;
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    lastReduced = reduced();
    media.addEventListener("change", onPreference);
    AccessibilityStore?.addChangeListener(onPreference);
    SelectedChannelStore?.addChangeListener(onRoute);
    SelectedGuildStore?.addChangeListener(onRoute);
    ApplicationStreamingStore?.addChangeListener(onStream);
    FluxDispatcher?.subscribe(event, onVoice);
    const app = document.getElementById("app-mount");
    if (app) {
        mount = new MutationObserver(records => {
            if (!active || reduced()) return;
            if (panelRoot && !panelRoot.isConnected || sidebar && !sidebar.isConnected
                || containsNative(records, panelSelector + "," + rtc + "," + side + ",.panels_pog62O,.sidebarList_pog62O")) bind();
        });
    }
    bind();
}

export function stopVoiceChromeMotion() {
    if (!active) return;
    active = false;
    mount?.disconnect();
    mount = undefined;
    FluxDispatcher?.unsubscribe(event, onVoice);
    ApplicationStreamingStore?.removeChangeListener(onStream);
    SelectedGuildStore?.removeChangeListener(onRoute);
    SelectedChannelStore?.removeChangeListener(onRoute);
    AccessibilityStore?.removeChangeListener(onPreference);
    media?.removeEventListener("change", onPreference);
    media = undefined;
    clear();
}
