import { AccessibilityStore, CategoryCollapseStore, ChannelStore, PermissionsBits, PermissionStore, SelectedGuildStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

const scroller = ".scroller_ysO7Gy";
const category = ".containerDefault_yOdhm_ .mainContent_yOdhm_[aria-expanded][data-list-item-id^='channels___']";
const item = "[data-list-item-id^='channels___']";
const chevron = ".icon_yOdhm_";
const categoryId = /^channels___(\d{17,20})$/;
const serverId = /^\d{17,20}$/;
const roomKinds = new Set([0, 2, 5, 6, 13, 15, 16]);
const drag = ".containerDragAfter_yOdhm_, .containerDragBefore_yOdhm_, .containerUserOver_yOdhm_, [data-drop-hovering='true']";
const travelling = "[data-glide-room-travel-avatar]";
const glyphFlag = "data-glide-category-glyph";
const ease = "cubic-bezier(.19,.71,.22,1)";
const watchMs = 235;

type Scope = { root: HTMLElement; guild: string; top: number; view: DOMRect; };
type Channel = { id: string; node: HTMLElement; rect: DOMRect; opacity: number; type: number; inCategory: boolean; };
type Scene = { channels: Map<string, Channel>; header: DOMRect; glyph?: Element; };
type Paint = { rect: DOMRect; opacity: number; };
type Ticket = Scope & { id: string; close: boolean; before: Scene; glyphFrom: string; };
type Flight = {
    root: HTMLElement;
    id: string;
    rows: Map<string, HTMLElement>;
    glyph?: Element;
    cancel(): void;
};

let enabled = false;
let media: MediaQueryList | undefined;
let styles: HTMLStyleElement | undefined;
let candidate: Ticket | undefined;
let playing: Flight | undefined;
let observer: MutationObserver | undefined;
let owner: HTMLElement | undefined;
let retry: number | undefined;
let expires: number | undefined;

function reduced() {
    return media?.matches === true || AccessibilityStore?.useReducedMotion === true
        || document.documentElement.classList.contains("reduce-motion");
}

function readableChannel(id: string, guild: string) {
    const channel = ChannelStore?.getChannel(id);
    return channel?.guild_id === guild && PermissionStore?.can(PermissionsBits.VIEW_CHANNEL, channel) === true
        ? channel : undefined;
}

function viewport(root: HTMLElement) {
    const rect = root.getBoundingClientRect();
    const x = Math.max(0, rect.x + root.clientLeft);
    const y = Math.max(0, rect.y + root.clientTop);
    return new DOMRect(x, y, Math.max(0, Math.min(rect.right, x + root.clientWidth, window.innerWidth) - x),
        Math.max(0, Math.min(rect.bottom, y + root.clientHeight, window.innerHeight) - y));
}

function visible(rect: DOMRect, bounds: DOMRect, spare = 0) {
    return rect.width >= 8 && rect.height >= 8 && rect.left < bounds.right && rect.right > bounds.left
        && rect.top < bounds.bottom + spare && rect.bottom > bounds.top - spare;
}

function inMotion(root: HTMLElement) {
    return !!root.querySelector(drag + "," + travelling) || !!document.querySelector(".vc-glide-room-travel");
}

function getHeader(root: HTMLElement, id: string) {
    return root.querySelector<HTMLElement>(category + '[data-list-item-id="channels___' + id + '"]');
}

function snapshot(root: HTMLElement, id: string, guild: string, bounds: DOMRect, spare = 0): Scene | undefined {
    const header = getHeader(root, id);
    if (!header) return;
    const glyph = header.querySelector(chevron) ?? undefined;
    const channels = new Map<string, Channel>();
    const duplicate = new Set<string>();
    let section: string | undefined;
    for (const control of root.querySelectorAll<HTMLElement>(item)) {
        const channelId = categoryId.exec(control.dataset.listItemId ?? "")?.[1];
        if (!channelId || control.closest("[aria-hidden='true'], [role='dialog'], [data-popout-root]")) continue;
        const entry = readableChannel(channelId, guild);
        if (!entry || entry.type !== 4 && !roomKinds.has(entry.type)) continue;
        const heading = entry.type === 4;
        if (heading) {
            if (!control.matches(category)) continue;
            section = channelId;
        }
        // A server can surface the same channel in favorites and in its
        // actual category. Never animate a duplicate under the wrong header.
        const key = (section ?? "") + "/" + channelId;
        if (duplicate.has(key)) continue;
        if (channels.has(key)) {
            channels.delete(key);
            duplicate.add(key);
            continue;
        }
        const outer = control.closest<HTMLElement>("li");
        const visibleRow = outer?.getBoundingClientRect();
        // Keep voice participants and any other motion plugin independent of
        // the channel's own visible link. Only short plain rows move as a unit.
        const node = outer && visibleRow && visibleRow.height < 72
            && !outer.querySelector(":is([class^='voiceUser_'],[class*=' voiceUser_'])") ? outer : control;
        const rect = node === outer && visibleRow ? visibleRow : node.getBoundingClientRect();
        const css = visible(rect, bounds, spare) ? window.getComputedStyle(control) : undefined;
        const opacity = css?.visibility === "visible" ? Number(window.getComputedStyle(node).opacity) : 0;
        if (channels.size < 110) channels.set(key, {
            id: channelId, node, rect, opacity, type: entry.type, inCategory: !heading && section === id && entry.parent_id === id
        });
    }
    return { channels, header: header.getBoundingClientRect(), glyph };
}

function disconnectIfIdle() {
    if (candidate || playing) return;
    observer?.disconnect();
    observer = owner = undefined;
}

function stopWaiting() {
    candidate = undefined;
    if (retry !== undefined) window.cancelAnimationFrame(retry);
    if (expires !== undefined) window.clearTimeout(expires);
    retry = expires = undefined;
    disconnectIfIdle();
}

function reset() {
    stopWaiting();
    playing?.cancel();
    disconnectIfIdle();
}

function watch(root: HTMLElement) {
    if (owner === root && observer) return;
    observer?.disconnect();
    owner = root;
    observer = new MutationObserver(() => {
        if (inMotion(root)) reset();
        else if (candidate) flush();
    });
    observer.observe(root, { subtree: true, childList: true, attributes: true,
        attributeFilter: ["aria-expanded", "data-drop-hovering", "data-glide-room-travel-avatar"] });
}

function onIntent(event: Event) {
    if (!enabled || reduced() || event.defaultPrevented || !(event.target instanceof Element)) return;
    if (event instanceof KeyboardEvent && (event.repeat || !["Enter", " ", "ArrowRight", "ArrowLeft"].includes(event.key))) return;
    const button = event.target.closest<HTMLElement>(category);
    const root = button?.closest<HTMLElement>(scroller);
    const id = button && categoryId.exec(button.dataset.listItemId ?? "")?.[1];
    const guild = SelectedGuildStore?.getGuildId();
    if (!id || !root || !guild || !serverId.test(guild) || readableChannel(id, guild)?.type !== 4 || inMotion(root)
        || root.closest("[aria-hidden='true'], [role='dialog'], [data-popout-root]")) return;
    const bounds = viewport(root);
    if (bounds.height < 65 || !visible(button.getBoundingClientRect(), bounds)) return;
    const before = snapshot(root, id, guild, bounds);
    if (!before) return;
    const glyphFrom = before.glyph ? window.getComputedStyle(before.glyph).transform : "none";
    const close = button.getAttribute("aria-expanded") === "true";
    stopWaiting();
    candidate = { id, root, guild, top: root.scrollTop, view: bounds, close, before, glyphFrom };
    watch(root);
    expires = window.setTimeout(() => {
        expires = undefined;
        flush(true);
        stopWaiting();
    }, watchMs);
}

function onState() {
    if (!candidate) return;
    queueMicrotask(() => flush());
    if (retry === undefined) retry = window.requestAnimationFrame(() => { retry = undefined; flush(); });
}

function flush(final = false) {
    const request = candidate;
    if (!request) return;
    const { root, guild, id, close, view } = request;
    if (!enabled || reduced() || !root.isConnected || SelectedGuildStore?.getGuildId() !== guild || inMotion(root)
        || Math.abs(root.scrollTop - request.top) > 1.5 || readableChannel(id, guild)?.type !== 4) {
        reset();
        return;
    }
    const header = getHeader(root, id);
    if (!header || (header.getAttribute("aria-expanded") === "false") !== close
        || CategoryCollapseStore?.isCollapsed(id) !== close) return;
    const rendered = snapshot(root, id, guild, view, 120);
    if (!rendered) return;
    const diff = close
        ? [...request.before.channels].some(([key, row]) => row.inCategory && !rendered.channels.has(key))
        : [...rendered.channels].some(([key, row]) => row.inCategory && !request.before.channels.has(key));
    if (!diff && !final) return;

    const paint = new Map<string, Paint>();
    if (playing?.root === root) {
        if (playing.id === id && playing.glyph?.isConnected) request.glyphFrom = window.getComputedStyle(playing.glyph).transform;
        for (const [key, node] of playing.rows) if (node.isConnected) paint.set(key, {
            rect: node.getBoundingClientRect(), opacity: Number(window.getComputedStyle(node).opacity)
        });
    }
    stopWaiting();
    playing?.cancel();
    const after = snapshot(root, id, guild, view, 160);
    if (after) animate(request, after, paint, diff);
}

function echoLayer(bounds: DOMRect) {
    const layer = document.createElement("div");
    layer.className = "vc-glide-category-echo";
    layer.inert = true;
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, {
        position: "fixed", zIndex: "995", overflow: "hidden", pointerEvents: "none",
        top: bounds.y + "px", left: bounds.x + "px", width: bounds.width + "px", height: bounds.height + "px"
    });
    document.body.append(layer);
    return layer;
}

function silhouette(layer: HTMLElement, rect: DOMRect, bounds: DOMRect, voice: boolean, rtl: boolean) {
    // Abstract shapes only: no channel name, native DOM, avatar, log or access data.
    const stub = document.createElement("span");
    const width = Math.min(150, rect.width * .7);
    Object.assign(stub.style, {
        position: "absolute", height: Math.min(24, rect.height * .65) + "px", width: width + "px",
        left: (rtl ? rect.right - bounds.x - width - 12 : rect.x - bounds.x + 12) + "px",
        top: rect.y - bounds.y + Math.min(8, rect.height * .2) + "px", borderRadius: "7px",
        background: "color-mix(in srgb, currentColor 12%, transparent)",
        color: "var(--text-muted, #9396a4)"
    });
    const accent = document.createElement("i");
    Object.assign(accent.style, {
        position: "absolute", insetInlineStart: "7px", top: "calc(50% - 3px)", width: voice ? "7px" : "10px", height: "6px",
        borderRadius: voice ? "50%" : "2px", background: "currentColor", opacity: ".55"
    });
    stub.append(accent);
    layer.append(stub);
    return stub;
}

function animate(request: Ticket, after: Scene, paint: Map<string, Paint>, changed: boolean) {
    const { id, root, view, before, close } = request;
    const tracks: Animation[] = [];
    const carried = new Map<string, HTMLElement>();
    let layer: HTMLElement | undefined;
    let timer: number | undefined;
    let last = 0;
    let ended = false;
    let glyphOwned = false;
    const cancel = () => {
        if (ended) return;
        ended = true;
        if (timer !== undefined) window.clearTimeout(timer);
        for (const track of tracks) track.cancel();
        if (glyphOwned) after.glyph?.removeAttribute(glyphFlag);
        layer?.remove();
        if (playing?.cancel === cancel) playing = undefined;
        disconnectIfIdle();
    };
    const play = (node: Element, frames: Keyframe[], duration: number, delay = 0) => {
        tracks.push(node.animate(frames, { duration, delay, easing: ease, fill: "backwards" }));
        last = Math.max(last, duration + delay);
    };
    const shift = (dy: number, opacity?: number): Keyframe => opacity === undefined
        ? { translate: "0 " + dy + "px" } : { translate: "0 " + dy + "px", opacity };
    try {
        if (after.glyph && !after.glyph.hasAttribute(glyphFlag)) {
            after.glyph.setAttribute(glyphFlag, "");
            glyphOwned = true;
            const target = window.getComputedStyle(after.glyph).transform;
            play(after.glyph, [{ transform: request.glyphFrom, scale: ".87" },
                { transform: target, scale: "1.1", offset: .69 }, { transform: target, scale: "1" }], getMotionDuration(226));
        }
        if (changed) {
            const economy = isGlideEconomy();
            const rtl = window.getComputedStyle(root).direction === "rtl";
            const slide = getMotionDuration(252), reveal = getMotionDuration(210), step = getMotionDuration(14);
            let residents = 0, entrances = 0;
            for (const [key, next] of after.channels) {
                if (next.id === id || next.opacity < .02) continue;
                const prev = before.channels.get(key);
                const live = paint.get(key);
                if (prev && prev.opacity > .02 && visible(prev.rect, view) && visible(next.rect, view, 160)) {
                    const dy = (live?.rect ?? prev.rect).y - next.rect.y;
                    if (Math.abs(dy) > 1.25 && Math.abs(dy) < 280 && residents++ < (economy ? 8 : 18)) {
                        play(next.node, [shift(dy), shift(0)], slide);
                        carried.set(key, next.node);
                    }
                } else if (!close && next.inCategory && !prev && visible(next.rect, view) && entrances < (economy ? 4 : 10)) {
                    const from = live?.rect.y ?? Math.max(after.header.bottom - 3, next.rect.y - 115);
                    const dy = Math.min(10, Math.max(-190, from - next.rect.y));
                    const delay = live ? 0 : Math.min(entrances, 6) * step;
                    play(next.node, [
                        { ...shift(dy, live ? Math.min(1, live.opacity * 1.8) : 0), scale: live ? "1" : ".97 1", transformOrigin: rtl ? "right center" : "left center" },
                        { ...shift(0, 1), scale: "1" }
                    ], reveal, delay);
                    carried.set(key, next.node);
                    entrances++;
                }
            }
            if (close) {
                const erased = [...before.channels].filter(([key, row]) => row.inCategory && !after.channels.has(key) && row.opacity > .1
                    && visible(paint.get(key)?.rect ?? row.rect, view) && readableChannel(row.id, request.guild)?.parent_id === id).slice(0, economy ? 2 : 8).reverse();
                for (const [i, [key, row]] of erased.entries()) {
                    const from = paint.get(key)?.rect ?? row.rect;
                    layer ??= echoLayer(view);
                    const stub = silhouette(layer, from, view, row.type === 2 || row.type === 13, rtl);
                    const dy = Math.max(-156, Math.min(-6, after.header.bottom - from.y - 5));
                    play(stub, [shift(0, .66), { ...shift(dy, 0), scale: ".48 1", transformOrigin: rtl ? "right center" : "left center" }],
                        getMotionDuration(158), Math.min(i, 4) * getMotionDuration(9));
                    carried.set(key, stub);
                }
            }
        }
        if (!tracks.length) { cancel(); return; }
        const clock = document.timeline.currentTime;
        if (typeof clock === "number") for (const track of tracks) track.startTime = clock;
        playing = { root, id, rows: carried, glyph: after.glyph, cancel };
        watch(root);
        void Promise.allSettled(tracks.map(track => track.finished)).then(cancel);
        timer = window.setTimeout(cancel, last + 65);
    } catch { cancel(); }
}

function onScroll(event: Event) {
    if (candidate?.root === event.target || playing?.root === event.target) reset();
}

function onHand(event: Event) {
    if (!(event.target instanceof Element)) return;
    const list = event.target.closest(scroller);
    if (list && (candidate?.root === list || playing?.root === list)) reset();
}

export function startChannelCategoryMotion() {
    if (enabled) return;
    enabled = true;
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    media.addEventListener("change", reset);
    AccessibilityStore?.addChangeListener(reset);
    SelectedGuildStore?.addChangeListener(reset);
    CategoryCollapseStore?.addChangeListener(onState);
    styles = document.createElement("style");
    styles.textContent = chevron + "[" + glyphFlag + "]{transition:none!important}";
    document.head.append(styles);
    document.addEventListener("click", onIntent, true);
    document.addEventListener("keydown", onIntent, true);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("wheel", onHand, { capture: true, passive: true });
    document.addEventListener("touchmove", onHand, { capture: true, passive: true });
    document.addEventListener("dragstart", onHand, true);
    document.addEventListener("dragover", onHand, true);
    window.addEventListener("resize", reset);
}

export function stopChannelCategoryMotion() {
    if (!enabled) return;
    enabled = false;
    window.removeEventListener("resize", reset);
    document.removeEventListener("click", onIntent, true);
    document.removeEventListener("keydown", onIntent, true);
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("wheel", onHand, true);
    document.removeEventListener("touchmove", onHand, true);
    document.removeEventListener("dragstart", onHand, true);
    document.removeEventListener("dragover", onHand, true);
    CategoryCollapseStore?.removeChangeListener(onState);
    SelectedGuildStore?.removeChangeListener(reset);
    AccessibilityStore?.removeChangeListener(reset);
    media?.removeEventListener("change", reset);
    media = undefined;
    reset();
    styles?.remove();
    styles = undefined;
}
