import { AccessibilityStore, SelectedChannelStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isFocusMotionBusy } from "./motion";
import { isGlideEconomy } from "./motionBudget";
import { isNavigationAnimating } from "./navigationMotion";

const inCall = ".callContainer_hbKzX7 :is(.videoGridWrapper_QKgWuD, .voiceCallWrapper_QKgWuD, .root_FowdXv:has(.focusedVideo_QKgWuD))";
const preview = ".container_mBjXoo:has(.joinButton_mBjXoo)";
const ignored = "[data-popout-root], [aria-hidden=true], .minimum_hbKzX7, .poppedOut_hbKzX7, .popout_hbKzX7";
const media = "video, canvas, iframe, object, embed";
const avatar = ".background_SZIJT_ .avatarWrapper_SZIJT_";
const easeOut = "cubic-bezier(.22,.62,.20,1)";
const easeSettle = "cubic-bezier(.20,.64,.20,1)";
const limit = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

type Point = { x: number; y: number; };
type Mark = { id: number; pieces: number[]; origin: Point; };
type Scene = { element: HTMLElement; mark: Mark; };
type Attempt = {
    from: string | null; to: string | null; before?: Mark; committed?: number;
    observer: MutationObserver; timer: number; raf?: number; eligibleUntil?: number;
    seen: WeakSet<HTMLElement>; portraitsDone?: boolean;
};

let motion: MediaQueryList | undefined;
let previous: string | null | undefined;
let stable: { channel: string | null; mark: Mark; } | undefined;
let pending: Attempt | undefined;
let lastCheck: number | undefined;
let serial = 0;
let lastPage: string | undefined;
let stamps = new WeakMap<Element, { key?: string; id: number; }>();
const showing = new Map<Animation, string>();

function reduced() {
    return document.hidden || motion?.matches || AccessibilityStore?.useReducedMotion || document.documentElement.classList.contains("reduce-motion");
}

function address() {
    return /^\/channels\/(?:@me|\d+)\/(\d+)(?:\/\d+)?\/?$/.exec(location.pathname)?.[1];
}

function connection(): string | null | undefined {
    return SelectedChannelStore && (SelectedChannelStore.getVoiceChannelId() ?? null);
}

function visible(el: HTMLElement) {
    if (!el.isConnected || el.closest(ignored) || !el.getClientRects().length) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth
        && getComputedStyle(el).visibility === "visible";
}

function mid(el: Element): Point {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function token(el: Element) {
    const key = (el as HTMLElement).dataset?.glideTile;
    const old = stamps.get(el);
    if (old && old.key === key) return old.id;
    const id = ++serial;
    stamps.set(el, { key, id });
    return id;
}

function read(connected: boolean): Scene | undefined {
    const app = document.getElementById("app-mount");
    if (!app) return;
    const scenes = [...app.querySelectorAll<HTMLElement>(connected ? inCall : preview)].filter(visible);
    if (scenes.length !== 1) return;
    const el = scenes[0];
    const tiles = el.querySelectorAll("[data-glide-tile], [role=listitem]");
    const pieces: number[] = [];
    for (let i = 0; i < Math.min(tiles.length, 6); i++) pieces.push(token(tiles[i]));
    if (!pieces.length && el.firstElementChild) pieces.push(token(el.firstElementChild));
    const landmark = el.querySelector<HTMLElement>(".tiles_mBjXoo, .videoGrid_QKgWuD");
    return { element: el, mark: { id: token(el), pieces, origin: mid(landmark && visible(landmark) ? landmark : el) } };
}

function same(a: Mark, b: Mark) {
    return a.id === b.id && a.pieces.length === b.pieces.length && a.pieces.every((id, i) => id === b.pieces[i]);
}

function remember() {
    if (!motion || reduced() || pending || previous && address() !== previous) return;
    const s = read(!!previous);
    // Keep numbers only, never retain a detached room tree, stream or copy of anyone's profile.
    stable = s ? { channel: previous ?? null, mark: s.mark } : undefined;
}

function queueRemember() {
    if (lastCheck !== undefined || !motion || pending) return;
    lastCheck = requestAnimationFrame(() => { lastCheck = undefined; remember(); });
}

function disarm() {
    if (!pending) return;
    pending.observer.disconnect();
    clearTimeout(pending.timer);
    if (pending.raf !== undefined) cancelAnimationFrame(pending.raf);
    pending = undefined;
}

function cancel() {
    for (const effect of showing.keys()) effect.cancel();
    showing.clear();
}

type Part = { ms: number; dy: number; dx?: number; scale?: number; alpha?: number; delay?: number; };
function move(job: Attempt, channel: string, el: HTMLElement | null, part: Part) {
    if (!el || job.seen.has(el) || showing.size >= 9 || !visible(el) || el.matches(media) || el.querySelector(media)
        || typeof el.animate !== "function" || el.getAnimations().length) return;
    const style = getComputedStyle(el);
    const opacity = Number(style.opacity);
    if (opacity <= .06 || style.translate !== "none" || (part.scale && style.scale !== "none")) return;
    const from: Keyframe = { translate: (part.dx ?? 0) + "px " + part.dy + "px" };
    const to: Keyframe = { translate: "0px 0px" };
    if (part.alpha !== undefined) { from.opacity = opacity * part.alpha; to.opacity = opacity; }
    if (part.scale) { from.scale = String(part.scale); to.scale = "1"; }
    try {
        const effect = el.animate([from, to], { duration: getMotionDuration(part.ms), delay: getMotionDuration(part.delay ?? 0),
            fill: "backwards", easing: part.scale ? easeSettle : easeOut });
        showing.set(effect, channel);
        job.seen.add(el);
        const release = () => { showing.delete(effect); };
        void effect.finished.then(release, release);
    } catch { }
}

function portraits(job: Attempt, channel: string, el: HTMLElement, center: Point, out: boolean) {
    if (job.portraitsDone) return;
    let count = 0;
    const max = isGlideEconomy() ? 2 : 4;
    for (const art of el.querySelectorAll<HTMLElement>(avatar)) {
        const tile = art.closest<HTMLElement>("[data-glide-tile], .tile_mBjXoo");
        if (!tile || tile.querySelector(media) || !visible(art)) continue;
        // Streams have their own focus/PiP motion. Only animate real USER artwork; never its ring, label or surrounding tile.
        if (tile.dataset.glideTile && !/^\[(?:2|"user"),/i.test(tile.dataset.glideTile)) continue;
        const p = mid(art);
        move(job, channel, art, { ms: out ? 365 : 395, dx: Math.round(limit((center.x - p.x) * .07, -23, 23)),
            dy: Math.round(limit((center.y - p.y) * .06 + (out ? -8 : 10), -16, 20)), scale: out ? .93 : .90,
            alpha: .78, delay: count * 13 });
        if (++count === max) break;
    }
    // Later arrivals belong to roster motion, even inside the brief lazy-toolbar window.
    if (count) job.portraitsDone = true;
}

function compose(job: Attempt, scene: Scene, channel: string) {
    const el = scene.element;
    // A real, measured center from the outgoing view; clamp the travel rather than flinging artwork across a monitor.
    const center = job.from && job.to ? scene.mark.origin : job.before?.origin ?? scene.mark.origin;
    if (job.to) {
        const host = el.closest<HTMLElement>(".wrapper_hbKzX7");
        // Navigation can own the title on a simultaneous route change; the toolbar and new portraits remain independent.
        if (!isNavigationAnimating()) move(job, channel, host?.querySelector(".headerWrapper_hbKzX7") ?? null, { ms: 310, dy: -10, alpha: .76 });
        move(job, channel, host?.querySelector(".centerControls_hbKzX7") ?? null, { ms: 385, dy: 17, alpha: .72, delay: 32 });
        if (el.matches(".voiceCallWrapper_QKgWuD")) {
            // Voice-only lists already scale each item natively. Translate the media-free list once, no opacity and no second scale.
            move(job, channel, el, { ms: 365, dy: 13 });
        } else portraits(job, channel, el, center, false);
    } else {
        // The departed call is already gone. Choreograph the destination's native no-video preview, not a clone or overlay.
        portraits(job, channel, el, center, true);
        move(job, channel, el.querySelector(".channelName_mBjXoo"), { ms: 385, dy: 14, alpha: .67, delay: 12 });
        move(job, channel, el.querySelector(".participantsRow_mBjXoo"), { ms: 345, dy: 11, alpha: .72, delay: 37 });
        move(job, channel, el.querySelector(".joinButton_mBjXoo"), { ms: 405, dy: 18, scale: .96, alpha: .73, delay: 59 });
    }
}

function settle(job: Attempt) {
    if (pending !== job) return;
    if (reduced() || isFocusMotionBusy()) { disarm(); return; }
    const channel = job.to ?? job.from;
    if (!channel || address() !== channel || connection() !== job.to) return;
    const dest = read(!!job.to);
    if (!dest || job.to && job.from && job.before && same(job.before, dest.mark)) return;
    if (job.eligibleUntil && performance.now() > job.eligibleUntil) { disarm(); return; }
    if (job.committed !== dest.mark.id) {
        if (job.committed !== undefined) cancel(); // React replaced the destination, not a second connection change.
        job.committed = dest.mark.id;
        job.portraitsDone = false;
        // Short enrollment window for native lazy-mounted controls. Never wait to start showing what's already present.
        if (!job.eligibleUntil) {
            job.eligibleUntil = performance.now() + 210;
            clearTimeout(job.timer);
            job.timer = window.setTimeout(disarm, 212);
        }
    }
    stable = { channel: job.to, mark: dest.mark };
    compose(job, dest, channel);
}

function schedule(job: Attempt) {
    if (pending !== job || job.raf !== undefined) return;
    job.raf = requestAnimationFrame(() => { job.raf = undefined; settle(job); });
}

function onConnection() {
    const next = connection();
    if (next === undefined) return;
    if (showing.size && ![...showing.values()].includes(address() ?? "")) cancel();
    const before = previous;
    previous = next;
    const page = address(), pageChanged = page !== lastPage;
    lastPage = page;
    if (before === undefined || before === next) {
        if (pending) schedule(pending);
        else if (pageChanged || !stable && next && page === next) queueRemember();
        return;
    }
    const old = pending && pending.committed === undefined ? pending.from : before;
    const src = stable?.channel === old ? stable.mark : undefined;
    disarm();
    cancel();
    stable = undefined;
    if (old === next || !motion || reduced()) { queueRemember(); return; }
    // Never use the still-mounted source room as the destination when switching channels.
    if (old && next && !src) return;
    const app = document.getElementById("app-mount");
    if (!app) return;
    const job: Attempt = { from: old, to: next, before: src, seen: new WeakSet(),
        observer: new MutationObserver(() => schedule(job)), timer: window.setTimeout(() => {
            settle(job);
            if (pending === job && !job.committed) disarm();
        }, 1050) };
    pending = job;
    job.observer.observe(app, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-glide-tile", "hidden"] });
    schedule(job);
}

function input(event: Event) {
    if (!(event.target instanceof Element)) return;
    // Native controls stay interactive at every frame: a click on a moving one or Escape immediately yields.
    if (pending || showing.size) {
        const key = event instanceof KeyboardEvent ? event.key : undefined;
        if (key === "Escape" || isFocusMotionBusy() || event.target.closest(".wrapper_hbKzX7, .container_mBjXoo, a[href], [role=link]")) {
            disarm(); cancel();
        }
    }
    // Text input, shortcuts and ordinary call controls never change the measured origin. A real join CTA
    // refreshes preview geometry; an existing voice baseline was recorded at native connection/route commit.
    if (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key)) return;
    if (event.target.closest("[contenteditable], input, textarea")) return;
    if (event.target.closest(".joinButton_mBjXoo") || !stable && event.target.closest(".wrapper_hbKzX7")) remember();
}

let lastReduced = false;
function preference() {
    const next = !!reduced();
    if (next === lastReduced) return;
    lastReduced = next;
    if (next) { disarm(); cancel(); }
    else queueRemember();
}

export function startSelfTransition() {
    if (motion) return;
    motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    lastReduced = !!reduced();
    previous = connection();
    lastPage = address();
    remember();
    SelectedChannelStore?.addChangeListener(onConnection);
    AccessibilityStore?.addChangeListener(preference);
    motion.addEventListener("change", preference);
    document.addEventListener("visibilitychange", preference);
    document.addEventListener("pointerdown", input, true);
    document.addEventListener("keydown", input, true);
}

export function stopSelfTransition() {
    SelectedChannelStore?.removeChangeListener(onConnection);
    AccessibilityStore?.removeChangeListener(preference);
    motion?.removeEventListener("change", preference);
    document.removeEventListener("visibilitychange", preference);
    document.removeEventListener("pointerdown", input, true);
    document.removeEventListener("keydown", input, true);
    if (lastCheck !== undefined) cancelAnimationFrame(lastCheck);
    lastCheck = previous = stable = motion = lastPage = undefined;
    stamps = new WeakMap();
    serial = 0;
    disarm();
    cancel();
}
