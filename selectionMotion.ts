import { AccessibilityStore, ChannelStore, PermissionsBits, PermissionStore, SelectedChannelStore, SelectedGuildStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

const rails = {
    guild: "nav.wrapper_5dqHTG .tree_5dqHTG .scroller_5dqHTG",
    channel: ".scroller_ysO7Gy",
    dm: ".privateChannels_u88IQl .scroller_Bce46W"
} as const;
const guildItem = ".listItem_rwEpIL";
const guildPill = ".item__o8_Xq.selected__o8_Xq";
const pillHost = ".wrapper__o8_Xq";
const channelLink = ".link_TNyK-N";
const dmLink = ".link_zln_tS";
const own = "data-glide-selection-pill";
const motionGuard = "[data-glide-folder-visual], [data-glide-category-glyph], [data-glide-room-travel-avatar],"
    + " .sorting_IaPwK5, .containerDragAfter_yOdhm_, .containerDragBefore_yOdhm_, [data-drop-hovering='true']";
const unavailable = "[aria-hidden='true'], [data-popout-root], [role='dialog'], .vc-betterFolders-sidebar";
const idPattern = /^\d{17,20}$/;
const roomKinds = new Set([0, 2, 5, 6, 10, 11, 12, 13, 15, 16]);
const ease = "cubic-bezier(.20,.74,.24,1)";
const waitMs = 205;

type Kind = keyof typeof rails;
type State = { guild?: string; channel?: string; };
type Look = { color: string; text: string; radius: string; rtl: boolean; };
type Anchor = { node: HTMLElement; clip?: HTMLElement; };
type Seed = Look & { id: string; root: HTMLElement; rect: DOMRect; view: DOMRect; top: number; };
type Intent = { kind: Kind; from: Seed; to: string; guild?: string; };
type Paint = { rect: DOMRect; opacity: number; };
type Flight = { root: HTMLElement; kind: Kind; to: string; paint(): Paint | undefined; stop(): void; };

let active = false;
let media: MediaQueryList | undefined;
let forced: MediaQueryList | undefined;
let style: HTMLStyleElement | undefined;
let selected: State = {};
let waiting: Intent | undefined;
let playing: Flight | undefined;
let observer: MutationObserver | undefined;
let observing: HTMLElement | undefined;
let retry: number | undefined;
let expiry: number | undefined;
let refresh: number | undefined;
const memory = new Map<Kind, Seed>();

function id(value: unknown): string | undefined {
    return typeof value === "string" && idPattern.test(value) ? value : undefined;
}

function read(): State {
    return { guild: id(SelectedGuildStore?.getGuildId()), channel: id(SelectedChannelStore?.getCurrentlySelectedChannelId?.()) };
}

function reduced() {
    return media?.matches === true || forced?.matches === true || AccessibilityStore?.useReducedMotion === true
        || document.documentElement.classList.contains("reduce-motion");
}

function viewport(root: HTMLElement) {
    const rect = root.getBoundingClientRect();
    const x = Math.max(0, rect.x + root.clientLeft);
    const y = Math.max(0, rect.y + root.clientTop);
    return new DOMRect(x, y, Math.max(0, Math.min(rect.right, x + root.clientWidth, window.innerWidth) - x),
        Math.max(0, Math.min(rect.bottom, y + root.clientHeight, window.innerHeight) - y));
}

function intersection(a: DOMRect, b: DOMRect) {
    const x = Math.max(a.left, b.left), y = Math.max(a.top, b.top);
    return new DOMRect(x, y, Math.max(0, Math.min(a.right, b.right) - x), Math.max(0, Math.min(a.bottom, b.bottom) - y));
}

function sameBox(a: DOMRect, b: DOMRect) {
    return Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) < 2 && Math.abs(a.width - b.width) < 2 && Math.abs(a.height - b.height) < 2;
}

function visualRoot(kind: Kind) {
    const roots = [...document.querySelectorAll<HTMLElement>(rails[kind])].filter(node =>
        node.clientHeight > 55 && node.clientWidth > 18 && !node.closest(unavailable) && !!node.getClientRects().length);
    return roots.length === 1 ? roots[0] : undefined;
}

function conflict(root: HTMLElement, kind: Kind) {
    return !!root.querySelector(motionGuard) || kind === "channel" && !!document.querySelector(".vc-glide-room-travel, .vc-glide-category-echo");
}

function nativeAccent(kind: Kind, root: HTMLElement, target: string, guild?: string): Anchor | undefined {
    if (kind === "guild") {
        const controls = [...root.querySelectorAll<HTMLElement>('[data-list-item-id="guildsnav___' + target + '"][aria-selected="true"]')]
            .filter(node => !node.closest(unavailable) && intersection(node.getBoundingClientRect(), viewport(root)).height >= 6);
        if (controls.length !== 1) return;
        const pill = controls[0].closest(guildItem)?.querySelector<HTMLElement>(guildPill);
        const clip = pill?.closest<HTMLElement>(pillHost);
        if (pill && clip) return { node: pill, clip };
        return;
    }
    const channel = ChannelStore?.getChannel(target);
    if (!channel) return;
    if (kind === "channel") {
        if (!guild || channel.guild_id !== guild || !roomKinds.has(channel.type)
            || PermissionStore?.can(PermissionsBits.VIEW_CHANNEL, channel) !== true) return;
        const links = [...root.querySelectorAll<HTMLElement>(channelLink + '[data-list-item-id="channels___' + target + '"][aria-current="page"]')]
            .filter(node => !!node.closest(".modeSelected_TNyK-N") && !node.closest(unavailable)
                && intersection(node.getBoundingClientRect(), viewport(root)).height >= 6);
        return links.length === 1 ? { node: links[0] } : undefined;
    }
    if (guild || channel.guild_id || channel.type !== 1 && channel.type !== 3) return;
    const links = [...root.querySelectorAll<HTMLElement>('a' + dmLink + '[href="/channels/@me/' + target + '"]')]
        .filter(node => !node.closest(unavailable) && intersection(node.getBoundingClientRect(), viewport(root)).height >= 6);
    if (links.length !== 1) return;
    const paint = links[0].closest<HTMLElement>(".interactive_zln_tS.interactiveSelected_zln_tS");
    if (paint) return { node: paint };
}

function measure(kind: Kind, root: HTMLElement, target: string, accent: Anchor): Seed | undefined {
    const view = viewport(root);
    if (view.height < 50 || view.width < 18 || kind === "guild" && view.width > view.height) return;
    const raw = accent.node.getBoundingClientRect();
    const local = accent.clip ? intersection(raw, accent.clip.getBoundingClientRect()) : raw;
    const rect = intersection(local, view);
    const css = window.getComputedStyle(accent.node);
    if (rect.height < 6 || rect.width < (kind === "guild" ? 1 : 16) || css.visibility !== "visible") return;
    return {
        id: target, root, rect, view, top: root.scrollTop,
        color: css.backgroundColor, text: css.color, radius: css.borderRadius, rtl: css.direction === "rtl"
    };
}

function remember(kind: Kind, target: string, guild?: string, root = visualRoot(kind)) {
    if (!root || conflict(root, kind)) return;
    const anchor = nativeAccent(kind, root, target, guild);
    const snap = anchor && measure(kind, root, target, anchor);
    if (snap) memory.set(kind, snap);
    return snap;
}

function rebase() {
    const now = read();
    if (now.guild) remember("guild", now.guild);
    if (now.channel) remember(now.guild ? "channel" : "dm", now.channel, now.guild);
}

function queueRebase(delay = 75) {
    if (refresh !== undefined) window.clearTimeout(refresh);
    if (!active || reduced()) return;
    refresh = window.setTimeout(() => { refresh = undefined; rebase(); }, delay);
}

function disconnectIfIdle() {
    if (waiting || playing) return;
    observer?.disconnect();
    observer = observing = undefined;
}

function stopWaiting() {
    waiting = undefined;
    if (retry !== undefined) window.cancelAnimationFrame(retry);
    if (expiry !== undefined) window.clearTimeout(expiry);
    retry = expiry = undefined;
    disconnectIfIdle();
}

function reset() {
    stopWaiting();
    playing?.stop();
    if (refresh !== undefined) window.clearTimeout(refresh);
    refresh = undefined;
    memory.clear();
    disconnectIfIdle();
}

function watch(root: HTMLElement) {
    if (observer && observing === root) return;
    observer?.disconnect();
    observing = root;
    observer = new MutationObserver(() => {
        if (!root.isConnected || conflict(root, waiting?.kind ?? playing?.kind ?? "channel")) {
            stopWaiting();
            playing?.stop();
        } else if (waiting) flush();
    });
    observer.observe(root, { subtree: true, childList: true, attributes: true,
        attributeFilter: ["class", "aria-selected", "aria-current", "data-list-item-id", "data-glide-folder-visual",
            "data-glide-category-glyph", "data-glide-room-travel-avatar", "data-drop-hovering"] });
    if (root.parentElement) observer.observe(root.parentElement, { childList: true });
}

function belongs(target: string | undefined, guild: string | undefined) {
    const channel = target && ChannelStore?.getChannel(target);
    return !!channel && (guild ? channel.guild_id === guild : !channel.guild_id && (channel.type === 1 || channel.type === 3));
}

function onStore() {
    const now = read();
    const before = selected;
    if (now.guild === before.guild && now.channel === before.channel) return;
    selected = now;
    if (!active || reduced()) { reset(); return; }
    const kind = now.guild !== before.guild ? "guild" : now.guild ? "channel" : "dm";
    const from = kind === "guild" ? before.guild : before.channel;
    const to = kind === "guild" ? now.guild : now.channel;
    // The two native stores can publish separate commits for one server
    // change. An interim channel from another guild is not a second flight.
    if (kind !== "guild" && (!belongs(from, now.guild) || !belongs(to, now.guild))) {
        if (waiting?.kind === "guild" || playing?.kind === "guild") return;
        stopWaiting();
        playing?.stop();
        queueRebase(32);
        return;
    }
    if (playing && playing.kind !== kind) playing.stop();
    stopWaiting();
    if (!from || !to || from === to) { playing?.stop(); queueRebase(32); return; }

    const probe = visualRoot(kind);
    // A native store can fire before or after React repaints the old link.
    const live = playing?.kind !== kind && probe ? remember(kind, from, before.guild, probe) : undefined;
    const seed = live ?? memory.get(kind);
    if (!seed || seed.id !== from || !probe || seed.root !== probe || conflict(probe, kind)
        || Math.abs(seed.top - probe.scrollTop) > 1.5 || !sameBox(seed.view, viewport(probe))) {
        playing?.stop();
        queueRebase(32);
        return;
    }

    waiting = { kind, from: seed, to, guild: now.guild };
    watch(probe);
    queueMicrotask(flush);
    retry = window.requestAnimationFrame(() => { retry = undefined; flush(); });
    expiry = window.setTimeout(() => {
        stopWaiting();
        queueRebase(0);
    }, waitMs);
}

function flush() {
    const req = waiting;
    if (!req) return;
    const { kind, from, to, guild } = req;
    const root = from.root;
    const now = read();
    if (!active || reduced() || !(kind === "guild" ? now.guild === to : now.guild === guild && now.channel === to)
        || !root.isConnected || conflict(root, kind) || Math.abs(root.scrollTop - from.top) > 1.5 || !sameBox(from.view, viewport(root))) {
        stopWaiting();
        playing?.stop();
        return;
    }
    const destination = nativeAccent(kind, root, to, guild);
    if (!destination) return;

    // A guild pill has its own native height/translate transition. Settle that
    // decorative part for measurement; the selected tree item's ARIA stays intact.
    let pinned = false;
    if (kind === "guild" && !destination.node.hasAttribute(own)) {
        destination.node.setAttribute(own, "measure");
        pinned = true;
    }
    const after = measure(kind, root, to, destination);
    if (!after) {
        if (pinned) destination.node.removeAttribute(own);
        return;
    }
    const painted = playing?.root === root && playing.kind === kind && playing.to === from.id ? playing.paint() : undefined;
    const start = painted?.rect ?? from.rect;
    stopWaiting();
    playing?.stop();
    memory.set(kind, after);
    if (Math.abs(start.y - after.rect.y) < 2 && Math.abs(start.x - after.rect.x) < 2) {
        if (pinned) destination.node.removeAttribute(own);
        return;
    }
    fly(req, after, start, destination.node, pinned);
}

function layerOf(view: DOMRect) {
    const layer = document.createElement("div");
    layer.className = "vc-glide-selection";
    layer.inert = true;
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, {
        position: "fixed", zIndex: "992", overflow: "hidden", pointerEvents: "none",
        top: view.y + "px", left: view.x + "px", width: view.width + "px", height: view.height + "px"
    });
    document.body.append(layer);
    return layer;
}

function addShape(layer: HTMLElement, view: DOMRect, base: DOMRect, look: Look, guild: boolean) {
    const shape = document.createElement("span");
    shape.className = "vc-glide-selection-shape";
    const edge = "color-mix(in srgb, " + look.color + " 64%, " + look.text + " 36%)";
    Object.assign(shape.style, {
        display: "block", position: "absolute", transformOrigin: "top left",
        left: base.x - view.x + "px", top: base.y - view.y + "px", width: base.width + "px", height: base.height + "px",
        borderRadius: look.radius, boxSizing: "border-box",
        backgroundColor: guild ? look.color : "color-mix(in srgb, " + look.color + " 24%, transparent)",
        boxShadow: guild ? "none" : "inset 0 0 0 1px " + edge
    });
    if (!guild) {
        const lip = document.createElement("i");
        Object.assign(lip.style, {
            position: "absolute", insetInlineStart: "1px", top: "21%", height: "58%", width: "2px",
            borderRadius: "2px", backgroundColor: edge, direction: look.rtl ? "rtl" : "ltr"
        });
        shape.append(lip);
    }
    layer.append(shape);
    return shape;
}

function pose(at: DOMRect, base: DOMRect, opacity: number, offset?: number): Keyframe {
    return { translate: (at.x - base.x) + "px " + (at.y - base.y) + "px",
        scale: at.width / base.width + " " + at.height / base.height, opacity, offset };
}

function fly(req: Intent, target: Seed, start: DOMRect, native: HTMLElement, pinned: boolean) {
    const { view, rect, root } = target;
    const guild = req.kind === "guild";
    const layer = layerOf(view);
    const effects: Animation[] = [];
    let last = 0;
    let timer: number | undefined;
    let shape: HTMLElement | undefined;
    let launcher: HTMLElement | undefined;
    let ended = false;
    const stop = () => {
        if (ended) return;
        ended = true;
        if (timer !== undefined) window.clearTimeout(timer);
        for (const effect of effects) effect.cancel();
        layer.remove();
        if (pinned) native.removeAttribute(own);
        if (playing?.stop === stop) playing = undefined;
        disconnectIfIdle();
    };
    const play = (node: HTMLElement, frames: Keyframe[], base: number, extras: { delay?: number; fill?: FillMode; } = {}) => {
        const duration = getMotionDuration(base);
        effects.push(node.animate(frames, { duration, easing: ease, fill: extras.fill ?? "both", delay: extras.delay ?? 0 }));
        last = Math.max(last, duration + (extras.delay ?? 0));
    };
    try {
        const paintGuild = guild && pinned;
        const dist = Math.abs(rect.y - start.y);
        shape = addShape(layer, view, rect, target, guild);
        if (dist > Math.min(196, view.height * .52)) {
            const direction = Math.sign(rect.y - start.y);
            launcher = addShape(layer, view, start, req.from, guild);
            const away = new DOMRect(start.x, start.y + direction * 21, start.width, start.height * .84);
            const arrival = new DOMRect(rect.x, rect.y - direction * 24, rect.width, rect.height * .78);
            play(launcher, [pose(start, start, .76), pose(away, start, 0)], 120);
            play(shape, [pose(arrival, rect, 0), pose(rect, rect, paintGuild ? 1 : .82, .7), pose(rect, rect, paintGuild ? 1 : 0)],
                190, { delay: getMotionDuration(48) });
        } else {
            const middle = new DOMRect(start.x + (rect.x - start.x) * .68, start.y + (rect.y - start.y) * .68,
                start.width + (rect.width - start.width) * .68, rect.height * (guild ? 1.09 : 1));
            play(shape, [
                pose(start, rect, paintGuild ? 1 : .66),
                pose(middle, rect, paintGuild ? 1 : .88, .53),
                pose(rect, rect, paintGuild ? 1 : .62, .83),
                pose(rect, rect, paintGuild ? 1 : 0)
            ], Math.min(300, 193 + Math.sqrt(dist) * 7));
        }
        if (paintGuild) native.setAttribute(own, "flight");
        const origin = document.timeline.currentTime;
        if (typeof origin === "number") for (const effect of effects) effect.startTime = origin;
        playing = { root, kind: req.kind, to: req.to, stop,
            paint: () => {
                let best: Paint | undefined;
                for (const piece of [shape, launcher]) {
                    if (!piece?.isConnected) continue;
                    const opacity = Number(window.getComputedStyle(piece).opacity);
                    const b = piece.getBoundingClientRect();
                    if (opacity > (best?.opacity ?? .12) && intersection(b, view).height > 6) best = { rect: b, opacity };
                }
                return best;
            }
        };
        watch(root);
        void Promise.allSettled(effects.map(effect => effect.finished)).then(stop);
        timer = window.setTimeout(stop, last + 55);
    } catch { stop(); }
}

function onIntent(event: Event) {
    if (!active || reduced() || !(event.target instanceof Element)) return;
    if (event instanceof KeyboardEvent && (event.repeat || !["Enter", " "].includes(event.key))) return;
    const now = read();
    const target = event.target;
    for (const kind of Object.keys(rails) as Kind[]) {
        const root = target.closest<HTMLElement>(rails[kind]);
        if (!root) continue;
        const source = kind === "guild" ? now.guild : now.channel;
        if (source && !(kind === "dm" && now.guild || kind === "channel" && !now.guild)) remember(kind, source, now.guild, root);
        break;
    }
}

function onMotionInput(event: Event) {
    const native = event.target;
    if (!(native instanceof Element)) return;
    const root = native.closest(Object.values(rails).join(","));
    if (!root) return;
    if (waiting?.from.root === root) stopWaiting();
    if (playing?.root === root) playing.stop();
    queueRebase();
}

function onViewportChange() {
    reset();
    if (active && !reduced()) queueRebase();
}

export function startSelectionMotion() {
    if (active) return;
    active = true;
    selected = read();
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    forced = window.matchMedia("(forced-colors: active)");
    media.addEventListener("change", onViewportChange);
    forced.addEventListener("change", onViewportChange);
    AccessibilityStore?.addChangeListener(onViewportChange);
    SelectedGuildStore?.addChangeListener(onStore);
    SelectedChannelStore?.addChangeListener(onStore);
    style = document.createElement("style");
    style.textContent = ".item__o8_Xq[" + own + "]{transition:none!important}"
        + ".item__o8_Xq[" + own + "='flight']{opacity:0!important}";
    document.head.append(style);
    document.addEventListener("click", onIntent, true);
    document.addEventListener("keydown", onIntent, true);
    document.addEventListener("scroll", onMotionInput, { passive: true, capture: true });
    document.addEventListener("wheel", onMotionInput, { passive: true, capture: true });
    document.addEventListener("touchmove", onMotionInput, { passive: true, capture: true });
    document.addEventListener("dragstart", onMotionInput, true);
    document.addEventListener("dragover", onMotionInput, true);
    window.addEventListener("resize", onViewportChange);
    if (!reduced()) rebase();
    queueRebase(75);
}

export function stopSelectionMotion() {
    if (!active) return;
    active = false;
    window.removeEventListener("resize", onViewportChange);
    document.removeEventListener("click", onIntent, true);
    document.removeEventListener("keydown", onIntent, true);
    document.removeEventListener("scroll", onMotionInput, true);
    document.removeEventListener("wheel", onMotionInput, true);
    document.removeEventListener("touchmove", onMotionInput, true);
    document.removeEventListener("dragstart", onMotionInput, true);
    document.removeEventListener("dragover", onMotionInput, true);
    AccessibilityStore?.removeChangeListener(onViewportChange);
    SelectedGuildStore?.removeChangeListener(onStore);
    SelectedChannelStore?.removeChangeListener(onStore);
    media?.removeEventListener("change", onViewportChange);
    forced?.removeEventListener("change", onViewportChange);
    media = forced = undefined;
    reset();
    selected = {};
    style?.remove();
    style = undefined;
}
