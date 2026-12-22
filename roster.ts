import { AccessibilityStore, SelectedChannelStore, UserStore, VoiceStateStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isLocalShareStarting, listenForLocalShareStart } from "./localShareStartup";
import { isFocusMotionBusy } from "./motion";
import { canRenderMotionBlur, motionBlurFrames } from "./motionBlur";

const call = ".callContainer_hbKzX7";
const grid = ".videoGrid_QKgWuD";
const rail = ".participantsWrapperAnimated_FowdXv";
const focus = ".videoWrapperAnimated_QKgWuD .focusedVideo_QKgWuD[data-glide-tile]";
const tag = "[data-glide-tile]";
const gridCell = ".tile_xFRALB";
const activitiesCard = ".root_vXFZs9";
const slideBaseMs = 245;

type Members = { channel: string; users: Set<string>; };
type View = { root: HTMLElement; lane: HTMLElement; focusKey?: string; };
type Shown = { element: HTMLElement; cell: HTMLElement; bounds: DOMRect; within: boolean; };
const inFlight = new Map<string, { first: DOMRect; last: DOMRect; motion: Animation; }>();
type Baseline = { view: View; tiles: Map<string, Shown>; users: Set<string>; };
type Pending = {
    from: Members;
    to: Members;
    view: View;
    before: Map<string, Shown>;
    fades: Map<string, string>;
    observer: MutationObserver;
    timeout: number;
    paint?: number;
    sizing?: ResizeObserver;
    unchangedAt?: number;
    staged?: Map<HTMLElement, Animation>;
};

let releaseShare: (() => void) | undefined;
let previous: Members | undefined;
let pending: Pending | undefined;
let osMotion: MediaQueryList | undefined;
const flights = new Map<Animation, HTMLElement | undefined>();
let lastUi: Baseline | undefined;
let priorUi: Baseline | undefined;
let watchedRoot: HTMLElement | undefined;
let watchedLane: HTMLElement | undefined;
let domObserver: MutationObserver | undefined;
let sizeObserver: ResizeObserver | undefined;
let cacheFrame: number | undefined;
let focusRebase: number | undefined;

function members(): Members | undefined {
    const channel = SelectedChannelStore?.getVoiceChannelId();
    const self = UserStore?.getCurrentUser()?.id;
    const states = channel && VoiceStateStore?.getVoiceStatesForChannel(channel);
    if (!channel || !self || !states || !Object.hasOwn(states, self)) return;
    return { channel, users: new Set(Object.keys(states)) };
}

function reduced() {
    return isLocalShareStarting() || osMotion?.matches === true || AccessibilityStore?.useReducedMotion === true;
}

function view(root: HTMLElement): View | undefined {
    const grids = root.querySelectorAll<HTMLElement>(grid);
    const focuses = root.querySelectorAll<HTMLElement>(focus);
    if (grids.length === 1 && focuses.length === 0) return { root, lane: grids[0] };
    if (grids.length !== 0 || focuses.length !== 1) return;
    const rails = root.querySelectorAll<HTMLElement>(rail);
    if (rails.length !== 1) return;
    const focusKey = focuses[0].dataset.glideTile;
    if (focusKey) return { root, lane: rails[0], focusKey };
}

function currentView() {
    const views = [...document.querySelectorAll<HTMLElement>(call)].flatMap(root => {
        if (root.getClientRects().length === 0) return [];
        const current = view(root);
        return current ? [current] : [];
    });
    if (views.length === 1) return views[0];
}

function userKey(element: HTMLElement) {
    const key = element.dataset.glideTile;
    if (!key || !/^\[(?:2|"user"),/i.test(key)) return;
    try {
        const [, id] = JSON.parse(key);
        if (typeof id === "string" && id) return id;
    } catch { }
}

function snapshot({ root, lane, focusKey }: View) {
    const result = new Map<string, Shown>();
    const duplicates = new Set<string>();
    const rootBounds = root.getBoundingClientRect();
    const laneBounds = lane.getBoundingClientRect();
    const left = Math.max(rootBounds.left, laneBounds.left), top = Math.max(rootBounds.top, laneBounds.top);
    const right = Math.min(rootBounds.right, laneBounds.right), bottom = Math.min(rootBounds.bottom, laneBounds.bottom);
    if (right <= left || bottom <= top || focusKey && window.getComputedStyle(lane).visibility === "hidden") return result;
    const items = lane.querySelectorAll<HTMLElement>(focusKey ? tag : `${tag}, ${activitiesCard}[data-call-tile]`);
    for (const element of items) {
        // Voice membership uses plain user IDs; layout also includes the stream
        // and Activities slots, which change rows/size along with the people.
        const key = element.dataset.glideTile;
        const id = userKey(element) ?? (key ? `tile:${key}` : "tile:activities");
        if (duplicates.has(id)) continue;
        if (result.has(id)) {
            duplicates.add(id);
            result.delete(id);
            continue;
        }
        const container = !focusKey && element.closest<HTMLElement>(gridCell);
        const cell = container && lane.contains(container) ? container : element;
        const bounds = cell.getBoundingClientRect();
        if (bounds.width < 2 || bounds.height < 2 || bounds.right <= left || bounds.bottom <= top
            || bounds.left >= right || bounds.top >= bottom) continue;
        const within = bounds.left >= left - 1 && bounds.top >= top - 1 && bounds.right <= right + 1 && bounds.bottom <= bottom + 1;
        result.set(id, { element, cell, bounds, within });
    }
    return result;
}

function sameView(a: View, b: View) {
    return a.root === b.root && a.focusKey === b.focusKey;
}

function structuralChange(records: MutationRecord[]) {
    for (const record of records) {
        if (record.type === "attributes") return true;
        for (const nodes of [record.addedNodes, record.removedNodes]) for (const node of nodes) {
            if (node instanceof Element && (node.matches(tag) || node.querySelector(tag))) return true;
        }
    }
    return false;
}

function track(current: View) {
    if (watchedRoot !== current.root) {
        domObserver?.disconnect();
        watchedRoot?.removeEventListener("scroll", queueBaseline, true);
        watchedRoot = current.root;
        watchedLane = undefined;
        watchedRoot.addEventListener("scroll", queueBaseline, { capture: true, passive: true });
        domObserver ??= new MutationObserver(records => {
            if (structuralChange(records)) queueBaseline();
        });
        domObserver.observe(current.root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-glide-tile"] });
    }
    if (watchedLane !== current.lane && typeof ResizeObserver === "function") {
        sizeObserver ??= new ResizeObserver(queueBaseline);
        sizeObserver.disconnect();
        sizeObserver.observe(current.root);
        sizeObserver.observe(current.lane);
        watchedLane = current.lane;
    }
}

function queueBaseline() {
    if (!previous || cacheFrame !== undefined || reduced()) return;
    cacheFrame = window.requestAnimationFrame(() => {
        cacheFrame = undefined;
        if (!previous || pending || flights.size || reduced()) return;
        const current = currentView();
        if (!current || (current.focusKey && isFocusMotionBusy())) return;
        track(current);
        const tiles = snapshot(current);
        if ([...tiles.keys()].some(id => !id.startsWith("tile:") && !previous?.users.has(id))) return;
        if (lastUi && sameView(lastUi.view, current)
            && [...lastUi.tiles.keys()].some(id => !tiles.has(id))) priorUi = lastUi;
        lastUi = { view: current, tiles, users: previous.users };
    });
}

function clearBaseline() {
    domObserver?.disconnect();
    sizeObserver?.disconnect();
    watchedRoot?.removeEventListener("scroll", queueBaseline, true);
    watchedRoot = watchedLane = undefined;
    lastUi = priorUi = undefined;
    if (cacheFrame !== undefined) window.cancelAnimationFrame(cacheFrame);
    if (focusRebase !== undefined) window.clearTimeout(focusRebase);
    cacheFrame = focusRebase = undefined;
}

function disarm() {
    if (!pending) return;
    pending.observer.disconnect();
    pending.sizing?.disconnect();
    pending.staged?.forEach(animation => animation.cancel());
    window.clearTimeout(pending.timeout);
    if (pending.paint !== undefined) window.cancelAnimationFrame(pending.paint);
    pending = undefined;
}

function cancelFlights() {
    for (const [animation, ghost] of flights) {
        animation.cancel();
        ghost?.remove();
    }
    flights.clear();
    inFlight.clear();
}

function abort() {
    disarm();
    cancelFlights();
}

function animate(element: HTMLElement, keyframes: Keyframe[], duration: number, ghost?: HTMLElement,
    delay = 0, easing = "cubic-bezier(0.18, 0.78, 0.24, 1)") {
    if (typeof element.animate !== "function") {
        ghost?.remove();
        return;
    }
    try {
        const animation = element.animate(keyframes, { duration, delay, easing, fill: "backwards" });
        flights.set(animation, ghost);
        const finish = () => {
            if (!flights.delete(animation)) return;
            ghost?.remove();
            if (!flights.size) queueBaseline();
        };
        void animation.finished.then(finish, finish);
        return animation;
    } catch { ghost?.remove(); }
}

// Move the outer grid cell, not the inner tile used by focus/fullscreen FLIP.
// That distinction matters when a membership change arrives during the final
// frames of a focus transition. Don't clamp a genuine 4-column/3-column reflow.
const protectedArt = ".background_SZIJT_ .avatarWrapper_SZIJT_, .overlayIconsContainer_7NOr2f, .indicators_7NOr2f";

function protectArt(tile: HTMLElement, sx: number, sy: number, start: number | null, slideMs: number) {
    if (Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;
    for (const node of tile.querySelectorAll<HTMLElement>(protectedArt)) {
        if (node.parentElement?.closest(protectedArt)) continue;
        // Reciprocal samples, with the same easing/clock as the outer cell.
        // Only a few are necessary for the neighbouring roster column counts.
        const frames = Array.from({ length: 13 }, (_, i) => {
            const t = i / 12;
            return { offset: t, composite: "add" as const, transform: `scale(${1 / (sx + (1 - sx) * t)}, ${1 / (sy + (1 - sy) * t)})` };
        });
        // Use the transform list additively. A focus flight may simultaneously
        // own the individual scale/origin properties on this exact descendant.
        const a = animate(node, frames, slideMs);
        if (a && start !== null) a.startTime = start;
    }
}

function intersectsSweep(a: DOMRect, b: DOMRect, other: DOMRect) {
    return Math.min(a.left, b.left) < other.right - 1 && Math.max(a.right, b.right) > other.left + 1
        && Math.min(a.top, b.top) < other.bottom - 1 && Math.max(a.bottom, b.bottom) > other.top + 1;
}

function displayedRect(first: DOMRect, last: DOMRect, motion: Animation) {
    const p = motion.effect?.getComputedTiming().progress ?? (motion.playState === "finished" ? 1 : 0);
    const mix = (a: number, b: number) => a + (b - a) * p;
    return new DOMRect(mix(first.x, last.x), mix(first.y, last.y), mix(first.width, last.width), mix(first.height, last.height));
}

function fadeDeparture(root: HTMLElement, { bounds }: Shown, fill: string) {
    const ghost = root.ownerDocument.createElement("div");
    ghost.className = "vc-glide-roster-departure";
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    Object.assign(ghost.style, {
        position: "fixed", zIndex: "0", pointerEvents: "none", borderRadius: "12px",
        left: `${bounds.left}px`, top: `${bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px`,
        backgroundColor: fill === "rgba(0, 0, 0, 0)" ? "var(--background-surface-high, #343641)" : fill
    });
    root.append(ghost);
    animate(ghost, [{ opacity: 0.65, scale: "1" }, { opacity: 0, scale: "0.96" }], getMotionDuration(180), ghost);
}

function settle(current: Pending, final = false) {
    if (pending !== current) return;
    if (!current.view.root.isConnected || reduced() || (current.view.focusKey && isFocusMotionBusy())) {
        abort();
        return;
    }
    const afterView = view(current.view.root);
    if (!afterView) return;
    if (afterView.focusKey !== current.view.focusKey) {
        disarm();
        return;
    }
    const after = snapshot(afterView);
    const joined = [...after].filter(([id]) => !current.from.users.has(id) && current.to.users.has(id));
    const gone = [...current.fades].filter(([id]) => !current.to.users.has(id) && !after.has(id));
    const vanished = [...current.before].some(([id]) => current.from.users.has(id) && !current.to.users.has(id) && !after.has(id));
    if (!joined.length && !vanished) return;

    const entries = new Set(joined.map(([id]) => id));
    const moves: { id: string; tile: Shown; from: DOMRect; x: number; y: number; sx: number; sy: number; }[] = [];
    for (const [id, tile] of after) {
        if (entries.has(id)) continue;
        const from = current.before.get(id)?.bounds;
        if (!from) continue;
        const to = tile.bounds;
        const x = from.x - to.x, y = from.y - to.y;
        // In the rail, where focus can own the inner tile itself, keep the old
        // translation-only behaviour. The grid has separate layout cells.
        const scaleCell = !afterView.focusKey && tile.cell !== tile.element;
        const sx = scaleCell ? from.width / to.width : 1, sy = scaleCell ? from.height / to.height : 1;
        if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && Math.abs(sx - 1) < 0.003 && Math.abs(sy - 1) < 0.003) continue;
        moves.push({ id, tile, from, x, y, sx, sy });
    }
    // React may update the list first and position the new cells one layout
    // later. An unchanged box must not consume the captured geometry.
    if (!moves.length && !final && !afterView.focusKey) {
        const stamp = Number(document.timeline.currentTime ?? performance.now());
        current.unchangedAt ??= stamp;
        if (stamp === current.unchangedAt) {
            // Never flash a freshly mounted cell or show a late departure ghost
            // if no survivor actually changes size/position. Hold one paint only.
            if (joined.length) current.staged ??= new Map();
            for (const [, { cell }] of joined) {
                if (current.staged?.has(cell)) continue;
                const hold = animate(cell, [{ opacity: 0 }, { opacity: 0 }], 210);
                if (hold) current.staged?.set(cell, hold);
            }
            return;
        }
    }
    disarm();
    const slideMs = getMotionDuration(slideBaseMs);
    const tick = document.timeline.currentTime;
    const start = typeof tick === "number" ? tick : null;
    // Only decorate actual travel. Capture intended paths before installing a
    // FLIP transform, and never filter the roster cell, live stream, or ring.
    const accents: { node: HTMLElement; frames: Keyframe[]; }[] = [];
    for (const { id, tile, from } of canRenderMotionBlur() ? moves.slice(0, 7) : []) {
        if (accents.length >= 3) break;
        const to = tile.bounds;
        const largest = Math.hypot(Math.abs(from.x - to.x) + Math.abs(from.width - to.width),
            Math.abs(from.y - to.y) + Math.abs(from.height - to.height));
        if (largest < 35) continue;
        const node = id === "tile:activities"
            ? tile.element.querySelector<HTMLElement>(".closeButtonContainer_vXFZs9")
            : id.startsWith("tile:") ? null : tile.element.querySelector<HTMLElement>(".background_SZIJT_ .avatarWrapper_SZIJT_")
                ?? tile.element.querySelector<HTMLElement>(".experimentOverlayTitle_7NOr2f");
        if (!node) continue;
        const box = node.getBoundingClientRect();
        const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
        // A centred avatar can stay in place even when its cell gets wider.
        const dx = from.x + (cx - to.x) * from.width / to.width - cx;
        const dy = from.y + (cy - to.y) * from.height / to.height - cy;
        const frames = motionBlurFrames(node, Math.hypot(dx, dy), 0.9, { x: dx, y: dy });
        if (frames && !node.getAnimations().some(a => a.effect instanceof KeyframeEffect
            && a.effect.getKeyframes().some(k => k.filter != null))) accents.push({ node, frames });
    }
    for (const { id, tile, from, x, y, sx, sy } of moves) {
        const outer = tile.cell !== tile.element;
        const layer = outer ? { zIndex: "2" } : {};
        const motion = animate(tile.cell, [
            { ...layer, translate: `${x}px ${y}px`, scale: `${sx} ${sy}`, transformOrigin: "0 0" },
            { ...layer, translate: "0px 0px", scale: "1 1", transformOrigin: "0 0" }
        ], slideMs);
        if (!motion) continue;
        if (start !== null) motion.startTime = start;
        if (outer) protectArt(tile.element, sx, sy, start, slideMs);
        inFlight.set(id, { first: from, last: tile.bounds, motion });
        const done = () => { if (inFlight.get(id)?.motion === motion) inFlight.delete(id); };
        void motion.finished.then(done, done);
    }
    for (const { node, frames } of accents) {
        const accent = animate(node, frames, slideMs);
        if (accent && start !== null) accent.startTime = start;
    }
    for (const [, tile] of joined) {
        // When a participant crosses the incoming cell (for example 3→4
        // columns), reveal the newcomer only after that participant has passed.
        const crossing = moves.some(({ from, tile: survivor }) => intersectsSweep(from, survivor.bounds, tile.bounds));
        const ap = animate(tile.cell, [{ opacity: 0 }, { opacity: 1 }], getMotionDuration(crossing ? 150 : 190), undefined, crossing ? slideMs : 0);
        if (ap && start !== null) ap.startTime = start;
    }
    for (const [id, fill] of gone) {
        const original = current.before.get(id);
        if (original) fadeDeparture(afterView.root, original, fill);
    }
    queueBaseline();
}

function queuePaint(current: Pending) {
    if (current.paint !== undefined || pending !== current) return;
    current.paint = window.requestAnimationFrame(() => {
        current.paint = undefined;
        settle(current);
        // A real DOM/size event owns retries. Only verify the existing one-paint hold on the next frame.
        if (pending === current && current.unchangedAt !== undefined) queuePaint(current);
    });
}

function syncRoster() {
    const before = previous;
    const after = previous = members();
    if (!before || !after || before.channel !== after.channel) {
        abort();
        clearBaseline();
        queueBaseline();
        return;
    }
    if (before.users.size === after.users.size && [...before.users].every(id => after.users.has(id))) return;
    if (reduced()) {
        abort();
        return;
    }

    const old = pending;
    const from = old?.from ?? before;
    const priorView = old?.view ?? currentView() ?? lastUi?.view;
    if (!priorView || !priorView.root.isConnected || (priorView.focusKey && isFocusMotionBusy())) {
        abort();
        return;
    }
    const removed = [...from.users].filter(id => !after.users.has(id));
    const added = [...after.users].filter(id => !from.users.has(id));
    const live = old ? undefined : snapshot(priorView);
    let original = old?.before ?? live ?? new Map<string, Shown>();
    if (live) {
        // React can paint the new tree before its sibling store listener gets the delta.
        for (const baseline of [lastUi, priorUi]) {
            if (!baseline || !sameView(baseline.view, priorView) || baseline.users.size !== from.users.size
                || [...from.users].some(id => !baseline.users.has(id)) || added.some(id => baseline.tiles.has(id))) continue;
            if (added.some(id => live.has(id)) || removed.some(id => baseline.tiles.has(id) && !live.has(id))) {
                original = baseline.tiles;
                break;
            }
        }
        track(priorView);
    }

    // If a second change lands mid-flight, its source is the currently drawn
    // interpolation, even if React has already moved the underlying DOM boxes.
    if (inFlight.size) {
        original = new Map(original);
        for (const [id, { first, last, motion }] of inFlight) {
            const shown = original.get(id);
            if (shown) original.set(id, { ...shown, bounds: displayedRect(first, last, motion) });
        }
    }
    const fades = old?.fades ?? new Map<string, string>();
    disarm();
    cancelFlights();
    if (!added.length && !removed.length) return;

    for (const id of removed) {
        const shown = original.get(id);
        if (!shown?.within || fades.has(id)) continue;
        const background = shown.element.querySelector<HTMLElement>(".background_SZIJT_") ?? shown.element;
        fades.set(id, shown.element.isConnected
            ? window.getComputedStyle(background).backgroundColor
            : "var(--background-surface-high, #343641)");
    }
    const now: Pending = {
        from, to: after, view: priorView, before: original, fades,
        observer: new MutationObserver(records => {
            if (structuralChange(records)) {
                if (now.sizing) for (const cell of priorView.lane.querySelectorAll<HTMLElement>(gridCell)) now.sizing.observe(cell);
                // React can remove a member and change the column sizing in
                // separate commits inside the same frame. Sample at layout.
                queuePaint(now);
            }
        }),
        timeout: window.setTimeout(() => {
            settle(now, true);
            if (pending === now) {
                disarm();
                queueBaseline();
            }
        }, 210)
    };
    pending = now;
    now.observer.observe(priorView.root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-glide-tile"] });
    if (!priorView.focusKey && typeof ResizeObserver === "function") {
        now.sizing = new ResizeObserver(() => queuePaint(now));
        now.sizing.observe(priorView.lane);
        for (const cell of priorView.lane.querySelectorAll<HTMLElement>(gridCell)) now.sizing.observe(cell);
    }
    queuePaint(now);
}

function afterClick(event: MouseEvent | KeyboardEvent) {
    if (reduced() || !(event.target instanceof Element) || !event.target.closest(call)) return;
    if ("key" in event && (event.repeat || !["Enter", " "].includes(event.key))) return;
    // Native share pickers, text fields and call toolbar buttons are not roster changes.
    if (!event.target.closest(tag)) return;
    if (!isFocusMotionBusy()) {
        queueBaseline();
        return;
    }
    abort();
    // Keep observing the root while focus animates: a roster event can arrive
    // before the focus flight ends. Grid cell boxes remain measurable.
    queueBaseline();
    if (focusRebase !== undefined) window.clearTimeout(focusRebase);
    focusRebase = window.setTimeout(queueBaseline, getMotionDuration(420) + 40);
}

function onResize() {
    abort();
    clearBaseline();
    queueBaseline();
}

function onMotionPreference() {
    if (reduced()) {
        abort();
        clearBaseline();
    } else queueBaseline();
}

export function startRoster() {
    osMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    releaseShare = listenForLocalShareStart(onMotionPreference);
    previous = members();
    VoiceStateStore?.addChangeListener(syncRoster);
    SelectedChannelStore?.addChangeListener(syncRoster);
    AccessibilityStore?.addChangeListener(onMotionPreference);
    osMotion.addEventListener("change", onMotionPreference);
    document.addEventListener("click", afterClick, true);
    document.addEventListener("keydown", afterClick, true);
    window.addEventListener("resize", onResize);
    queueBaseline();
}

export function stopRoster() {
    releaseShare?.(); releaseShare = undefined;
    VoiceStateStore?.removeChangeListener(syncRoster);
    SelectedChannelStore?.removeChangeListener(syncRoster);
    AccessibilityStore?.removeChangeListener(onMotionPreference);
    osMotion?.removeEventListener("change", onMotionPreference);
    document.removeEventListener("click", afterClick, true);
    document.removeEventListener("keydown", afterClick, true);
    window.removeEventListener("resize", onResize);
    osMotion = undefined;
    previous = undefined;
    abort();
    clearBaseline();
}
