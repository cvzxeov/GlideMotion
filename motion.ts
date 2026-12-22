import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isLocalShareStarting, listenForLocalShareStart } from "./localShareStartup";
import { canRenderMotionBlur, withMotionBlur } from "./motionBlur";

const tile = "[data-glide-tile]";
const guard = "data-glide-motion";
const unclipped = "data-glide-flight-unclip";
const visible = "data-glide-incoming-visible";
const bridgeClass = "vc-glide-handoff";
const nativeStreamType = 0;
const nativeHiddenStreamType = 1;
const nativeUserType = 2;
// Native user artwork and chrome, never the tile backdrop, speaking border or live video.
const userLayers = [
    { key: "avatar", selector: ".background_SZIJT_ .avatarWrapper_SZIJT_", anchor: "center" },
    { key: "caption", selector: ".overlayIconsContainer_7NOr2f", anchor: "start bottom" },
    { key: "warning", selector: ".indicators_7NOr2f", anchor: "end top" },
    { key: "actions", selector: ".overlayButtonContainer_7NOr2f", anchor: "end bottom" },
    { key: "videoDisabled", selector: ".overlayTop_7NOr2f > .videoDisabledTitle_7NOr2f", anchor: "start top" }
] as const;
const overlayControl = ".overlayButton_7NOr2f, .overlayButtonContainer_7NOr2f, .indicators_7NOr2f .interactive_7NOr2f";
const cameraRenderer = ".wrapper_rfWwnu.videoWrapper_7NOr2f";
const cameraVeil = ".previewWrapper_rfWwnu.loading_rfWwnu .emptyPreview_rfWwnu";
const cls = (name: string) => `:is([class^="${name}_"],[class*=" ${name}_"])`;
const call = cls("callContainer");
const grid = cls("videoGrid");
const focus = cls("focusedVideo");
const focusWrap = cls("videoWrapperAnimated");
const rail = cls("participantsWrapperAnimated");

type Bounds = Pick<DOMRect, "x" | "y" | "width" | "height">;
type LayerKey = typeof userLayers[number]["key"];
type UserSizes = Partial<Record<LayerKey, Bounds>>;
type Layout = { mode: "grid" | "focus"; focusTile: HTMLElement | null; tiles: Map<string, HTMLElement>; };
type Pending = {
    root: HTMLElement;
    toGrid: boolean;
    stream: boolean;
    source: Map<string, Bounds>;
    sourceNodes: HTMLElement[];
    userSizes: Map<string, UserSizes>;
    camera: boolean;
    key: string;
    timeout: number;
    observer: MutationObserver;
    visualObserver?: MutationObserver;
    sizingObserver?: ResizeObserver;
    sizingTarget?: HTMLElement;
    paintCheck?: number;
    bridge?: HTMLElement;
    bridgeTimer?: number;
    bridged?: boolean;
};
type LayerFlight = {
    element: HTMLElement;
    frames: Keyframe[];
    blur?: { distance: number; cap: number; trail: { x: number; y: number; }; };
};
type Flight = { element: HTMLElement; first: Keyframe; strip: HTMLElement | null; layers?: LayerFlight[]; };
const animations = new Set<Animation>();
const clipping = new Set<HTMLElement>();
let releaseShare: (() => void) | undefined;
let marked = false;
let pending: Pending | undefined;
let systemMotion: MediaQueryList | undefined;
let accessibility: typeof AccessibilityStore | undefined;
const revealed = new Set<HTMLElement>();
let revealObserver: MutationObserver | undefined;
let revealTimer: number | undefined;
let releaseCameraVeil: (() => void) | undefined;

export function makeKey(participant: unknown) {
    // Other enabled call effects need the native identity even when Focus is
    // turned off independently. The patch itself owns marking, not this flight.
    if (!participant || typeof participant !== "object" || !("type" in participant) || !("id" in participant)) return;
    const { type, id } = participant;
    if ((typeof type === "string" || typeof type === "number") && typeof id === "string" && id.length > 0) {
        return JSON.stringify([type, id]);
    }
}

function isStream(key: string) {
    return key.startsWith(`[${nativeStreamType},`)
        || key.startsWith(`[${nativeHiddenStreamType},`)
        || /^\["(?:stream|hidden_stream)",/i.test(key);
}

function isUser(key: string) {
    return key.startsWith(`[${nativeUserType},`) || /^\["user",/i.test(key);
}

function userLayer(element: HTMLElement, selector: string) {
    const child = element.querySelector<HTMLElement>(selector);
    if (child?.closest(tile) === element) return child;
}

function readUserSizes(element: HTMLElement): UserSizes {
    const sizes: UserSizes = {};
    for (const { key, selector } of userLayers) {
        const layer = userLayer(element, selector);
        const box = layer && readBounds(layer);
        if (box) sizes[key] = box;
    }
    return sizes;
}

function reduced() {
    return isLocalShareStarting() || systemMotion?.matches === true || AccessibilityStore?.useReducedMotion === true;
}

function readBounds(element: HTMLElement): Bounds | undefined {
    const { x, y, width, height } = element.getBoundingClientRect();
    if ([x, y, width, height].every(Number.isFinite) && width >= 2 && height >= 2) return { x, y, width, height };
}

function addUnique(tiles: Map<string, HTMLElement>, items: HTMLElement[]) {
    const duplicate = new Set<string>();
    for (const element of items) {
        const key = element.dataset.glideTile;
        if (!key || duplicate.has(key)) continue;
        if (tiles.has(key)) {
            duplicate.add(key);
            tiles.delete(key);
        } else {
            tiles.set(key, element);
        }
    }
}

function layout(root: HTMLElement, focusKey?: string, preferFocus = false): Layout | undefined {
    const elements = [...root.querySelectorAll<HTMLElement>(tile)];
    const gridTiles = elements.filter(el => el.closest(grid));
    const tiles = new Map<string, HTMLElement>();
    const focusTiles = elements.filter(el => el.matches(focus) && el.closest(focusWrap));
    const wanted = focusKey
        ? focusTiles.filter(el => el.dataset.glideTile === focusKey)
        : focusTiles;
    const focusTile = wanted.length === 1 ? wanted[0] : null;
    // Discord can retain a Grid wrapper alongside the incoming, exact Focus tile.
    if (gridTiles.length && (!preferFocus || !focusTile)) {
        addUnique(tiles, gridTiles);
        return { mode: "grid", focusTile: null, tiles };
    }
    if (focusTiles.length || root.querySelector(`${focusWrap} ${focus}`)) {
        addUnique(tiles, elements.filter(el => !!el.closest(rail) && !el.matches(focus)));
        if (focusTile?.dataset.glideTile) tiles.set(focusTile.dataset.glideTile, focusTile);
        return { mode: "focus", focusTile, tiles };
    }
}

function clearBridge(current: Pending) {
    if (current.bridgeTimer !== undefined) window.clearTimeout(current.bridgeTimer);
    current.bridgeTimer = undefined;
    current.bridge?.remove();
    current.bridge = undefined;
}

function hasDrawableSource({ root, sourceNodes }: Pending) {
    const styles = new Map<HTMLElement, CSSStyleDeclaration>();
    const opacity = new Map<HTMLElement, number>();
    const styleFor = (node: HTMLElement) => {
        let style = styles.get(node);
        if (!style) styles.set(node, style = window.getComputedStyle(node));
        return style;
    };
    function visibleOpacity(node: HTMLElement): number {
        if (node === root) return 1;
        const known = opacity.get(node);
        if (known !== undefined) return known;
        const { display, opacity: alpha, contentVisibility } = styleFor(node);
        const parent = node.parentElement;
        const measured = parent && display !== "none" && contentVisibility !== "hidden"
            ? Number(alpha) * visibleOpacity(parent)
            : 0;
        opacity.set(node, measured);
        return measured;
    }
    return sourceNodes.some(node => root.contains(node)
        && styleFor(node).visibility === "visible" && visibleOpacity(node) >= 0.08);
}

function bridgeEmpty(current: Pending) {
    if (!current.stream || current.bridged || hasDrawableSource(current)) return;
    current.bridged = true;
    const rootBox = readBounds(current.root);
    if (!rootBox) return;
    const surface = document.createElement("div");
    surface.className = bridgeClass;
    surface.setAttribute("aria-hidden", "true");
    Object.assign(surface.style, {
        left: `${rootBox.x}px`, top: `${rootBox.y}px`,
        width: `${rootBox.width}px`, height: `${rootBox.height}px`
    });
    for (const rect of [...current.source.values()].slice(0, 16)) {
        const card = document.createElement("span");
        Object.assign(card.style, {
            left: `${rect.x - rootBox.x}px`, top: `${rect.y - rootBox.y}px`,
            width: `${rect.width}px`, height: `${rect.height}px`
        });
        surface.append(card);
    }
    current.root.append(surface);
    current.bridge = surface;
    current.bridgeTimer = window.setTimeout(() => clearBridge(current), 85);
}

function disarm() {
    const previous = pending;
    pending = undefined;
    if (previous) {
        previous.observer.disconnect();
        previous.visualObserver?.disconnect();
        previous.sizingObserver?.disconnect();
        if (previous.paintCheck !== undefined) window.cancelAnimationFrame(previous.paintCheck);
        window.clearTimeout(previous.timeout);
        clearBridge(previous);
    }
}

function releaseClipping() {
    for (const element of clipping) element.removeAttribute(unclipped);
    clipping.clear();
}

function clearReveal() {
    revealObserver?.disconnect();
    revealObserver = undefined;
    if (revealTimer !== undefined) window.clearTimeout(revealTimer);
    revealTimer = undefined;
    for (const element of revealed) element.removeAttribute(visible);
    revealed.clear();
}

function revealIncoming(items: Set<HTMLElement>) {
    if (!items.size) return;
    const observer = new MutationObserver(records => {
        for (const { target } of records) {
            if (!(target instanceof HTMLElement) || !revealed.has(target)) continue;
            const opacity = target.style.opacity;
            if (opacity === "" || Number(opacity) >= 0.96 || target.style.visibility === "hidden") {
                target.removeAttribute(visible);
                revealed.delete(target);
            }
        }
        if (!revealed.size) clearReveal();
    });
    for (const item of items) {
        item.setAttribute(visible, "");
        revealed.add(item);
        observer.observe(item, { attributes: true, attributeFilter: ["style"] });
    }
    revealObserver = observer;
    revealTimer = window.setTimeout(clearReveal, 140);
}

function cancelAnimation() {
    releaseCameraVeil?.();
    for (const animation of animations) animation.cancel();
    animations.clear();
    releaseClipping();
    clearReveal();
}

function railClips(element: HTMLElement, wrapper: HTMLElement, checked: Set<HTMLElement>, clips: Set<HTMLElement>) {
    for (let parent = element.parentElement; parent && !checked.has(parent); parent = parent.parentElement) {
        checked.add(parent);
        if (parent === wrapper) {
            clips.add(parent);
            return;
        }
        const { overflowX, overflowY } = window.getComputedStyle(parent);
        if (/^(hidden|clip)$/.test(overflowX) || /^(hidden|clip)$/.test(overflowY)) clips.add(parent);
    }
}

function animate(element: HTMLElement, frames: Keyframe[], duration: number) {
    if (typeof element.animate !== "function") return;
    try {
        const animation = element.animate(frames, { duration, easing: "cubic-bezier(0.18, 0.78, 0.24, 1)" });
        animations.add(animation);
        const finished = () => {
            if (animations.delete(animation) && animations.size === 0) releaseClipping();
        };
        void animation.finished.then(finished, finished);
        return animation;
    } catch { }
}

function layerFlights(element: HTMLElement, previous: UserSizes, sx: number, sy: number, rtl: boolean, accents: boolean) {
    const offsets = new Set([0, 1]);
    // Match the tile's eased progress, with denser samples near the small end.
    // The reciprocals otherwise interpolate poorly over a Focus-to-rail scale.
    for (const scale of [sx, sy]) {
        const log = Math.log(scale);
        const steps = Math.ceil(Math.abs(log) / Math.log(1.15));
        for (let i = 1; i < steps; i++) {
            offsets.add(1 - Math.expm1(log * (1 - i / steps)) / (scale - 1));
        }
    }

    const lerp = (n: number, t: number) => n + (1 - n) * t;
    const factors = [...offsets].sort((a, b) => a - b).map(offset => ({
        offset, x: lerp(sx, offset), y: lerp(sy, offset)
    }));
    const flights: LayerFlight[] = [];
    for (const { key, selector, anchor } of userLayers) {
        const child = userLayer(element, selector);
        const to = child && readBounds(child);
        if (!child || !to) continue;

        const from = previous[key];
        // Typography is a uniform-size destination. Its box can get narrower
        // or hide a badge in the rail, which is not a request to stretch text.
        // If a caption only exists at the destination, start at its natural size.
        const bound = (n: number) => key === "avatar"
            ? Math.min(2.15, Math.max(0.465, n))
            : Math.min(1.5, Math.max(0.665, n));
        const h = from ? bound(from.height / to.height) : 1;
        const w = from && key === "avatar" ? bound(from.width / to.width) : h;
        const transformOrigin = anchor.replace("start", rtl ? "right" : "left").replace("end", rtl ? "left" : "right");
        const frames = factors.map(({ offset, x, y }) => ({
            offset, transformOrigin, scale: `${lerp(w, offset) / x} ${lerp(h, offset) / y}`
        }));
        let blur: LayerFlight["blur"];
        if (accents && from && (key === "avatar" || key === "caption")) {
            const trail = {
                x: from.x + from.width / 2 - to.x - to.width / 2,
                y: from.y + from.height / 2 - to.y - to.height / 2
            };
            const distance = Math.hypot(trail.x, trail.y);
            if (distance >= 36) blur = { distance, cap: key === "avatar" ? 1.08 : .72, trail };
        }
        flights.push({ element: child, frames, blur });
    }
    return flights;
}

function clearReadyCameraVeil(element: HTMLElement) {
    const renderer = userLayer(element, cameraRenderer);
    const video = renderer?.querySelector<HTMLVideoElement>("video.video_rfWwnu");
    const veil = renderer?.querySelector<HTMLElement>(cameraVeil);
    if (!video || !veil) return;

    // Do not synthesize a frame or hide a genuine empty/loading camera. If an
    // actual frame is already ready, omit only the redundant dark surface.
    // Discord's spinner and all video attributes remain under native control.
    const duration = 160;
    const deadline = performance.now() + duration;
    let effect: Animation | undefined;
    function restore() {
        effect?.cancel();
        effect = undefined;
    }
    function showReadyFrame() {
        if (effect || !video?.isConnected || !veil?.isConnected
            || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        const remaining = deadline - performance.now();
        if (remaining <= 0) return;
        try {
            effect = veil.animate([{ opacity: 0 }, { opacity: 0 }], { duration: remaining });
        } catch { }
    }
    function dispose() {
        window.clearTimeout(timeout);
        video?.removeEventListener("loadeddata", showReadyFrame);
        video?.removeEventListener("playing", showReadyFrame);
        video?.removeEventListener("emptied", restore);
        video?.removeEventListener("waiting", restore);
        restore();
        if (releaseCameraVeil === dispose) releaseCameraVeil = undefined;
    }

    const timeout = window.setTimeout(dispose, duration);
    releaseCameraVeil?.();
    releaseCameraVeil = dispose;
    video.addEventListener("loadeddata", showReadyFrame);
    video.addEventListener("playing", showReadyFrame);
    video.addEventListener("emptied", restore);
    video.addEventListener("waiting", restore);
    showReadyFrame();
}

function launch(next: Layout, previous: Pending, focusBox?: Bounds) {
    const plan: Flight[] = [];
    const stripBoxes = new Map<HTMLElement, DOMRect>();
    const checked = new Set<HTMLElement>();
    const clips = new Set<HTMLElement>();
    const incoming = new Set<HTMLElement>();
    const cameraTile = previous.camera ? next.tiles.get(previous.key) : undefined;
    const rtl = window.getComputedStyle(previous.root).direction === "rtl";
    const accents = canRenderMotionBlur();
    let focusedMoved = false;

    function considerIncoming(element: HTMLElement | null) {
        if (!element || element.style.visibility === "hidden") return;
        const opacity = element.style.opacity;
        if (opacity !== "" && Number(opacity) < 0.96) incoming.add(element);
    }

    for (const [key, element] of next.tiles) {
        const from = previous.source.get(key);
        if (!from) continue;
        const to = element === next.focusTile ? focusBox : readBounds(element);
        if (!to) continue;

        const strip = element.closest<HTMLElement>(rail);
        if (strip) {
            let stripBox = stripBoxes.get(strip);
            if (!stripBox) stripBoxes.set(strip, stripBox = strip.getBoundingClientRect());
            if (to.x + to.width <= stripBox.left || to.x >= stripBox.right) continue;
        }
        const x = from.x - to.x, y = from.y - to.y;
        const sx = from.width / to.width, sy = from.height / to.height;
        if (sx < 0.035 || sy < 0.035 || sx > 30 || sy > 30) continue;
        if (Math.abs(x) < 1 && Math.abs(y) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) continue;

        const user = previous.userSizes.get(key);
        plan.push({
            element, strip,
            first: { transformOrigin: "0 0", translate: `${x}px ${y}px`, scale: `${sx} ${sy}` },
            layers: user ? layerFlights(element, user, sx, sy, rtl, accents) : undefined
        });
        if (element === next.focusTile) focusedMoved = true;
    }

    if (!previous.toGrid && (previous.stream || cameraTile === next.focusTile)) {
        considerIncoming(next.focusTile?.closest<HTMLElement>(focusWrap) ?? null);
    }
    for (const { element, strip } of plan) {
        if (!strip) continue;
        if (!previous.toGrid && previous.stream) considerIncoming(strip);
        railClips(element, strip, checked, clips);
    }

    // Prefer avatars over captions on the same USER tile, and spend the
    // filter budget only on the most visible motion in a busy participant rail.
    if (accents) {
        const candidates = plan.flatMap(({ layers }) => {
            const first = layers?.find(layer => layer.blur);
            return first?.blur ? [{ layer: first, ...first.blur }] : [];
        }).sort((a, b) => b.distance - a.distance);
        let blurred = 0;
        for (const { layer, cap, distance, trail } of candidates.slice(0, 7)) {
            const frames = withMotionBlur(layer.element, layer.frames, cap, distance, trail);
            if (frames === layer.frames) continue;
            layer.frames = frames;
            if (++blurred >= 3) break;
        }
    }

    disarm();
    revealIncoming(incoming);
    for (const element of clips) {
        element.setAttribute(unclipped, "");
        clipping.add(element);
    }
    const firstTick = document.timeline.currentTime;
    const duration = getMotionDuration(420);
    for (const { element, first, layers } of plan) {
        const move = animate(element, [first, { transformOrigin: "0 0", translate: "0px 0px", scale: "1 1" }], duration);
        if (!move) continue;
        if (typeof firstTick === "number") move.startTime = firstTick;
        for (const { element, frames } of layers ?? []) {
            const counter = animate(element, frames, duration);
            if (counter && typeof firstTick === "number") counter.startTime = firstTick;
        }
    }
    if (cameraTile) clearReadyCameraVeil(cameraTile);
    if (next.focusTile && !focusedMoved && next.focusTile !== cameraTile) {
        const fade: Keyframe[] = [{ opacity: 0.86 }, { opacity: 1 }];
        if (!isUser(previous.key)) {
            fade[0].scale = "0.975";
            fade[1].scale = "1";
        }
        animate(next.focusTile, fade, getMotionDuration(280));
    }
    if (animations.size === 0) releaseClipping();
}

function settled(current: Pending) {
    if (pending !== current) return;
    if (!current.root.isConnected || reduced()) {
        disarm();
        return;
    }
    const next = layout(current.root, current.key, !current.toGrid);
    if (!next || next.mode !== (current.toGrid ? "grid" : "focus")) {
        bridgeEmpty(current);
        return;
    }
    const focusBox = next.focusTile ? readBounds(next.focusTile) : undefined;
    if (next.mode === "focus" && !focusBox) {
        const target = next.focusTile;
        if (target && current.sizingTarget !== target && typeof ResizeObserver === "function") {
            if (!current.sizingObserver) current.sizingObserver = new ResizeObserver(() => queuePaintCheck(current));
            current.sizingObserver.disconnect();
            current.sizingObserver.observe(target);
            current.sizingTarget = target;
        }
        bridgeEmpty(current);
        return;
    }
    launch(next, current, focusBox);
}

function queuePaintCheck(current: Pending) {
    if (pending !== current || current.paintCheck !== undefined) return;
    current.paintCheck = window.requestAnimationFrame(() => { current.paintCheck = undefined; settled(current); });
}

function watchDeparture(current: Pending) {
    const observer = new MutationObserver(() => {
        settled(current);
        // Only one next-paint recheck per mutation batch; never poll a playing call.
        if (!current.bridged) queuePaintCheck(current);
    });
    const checked = new Set<HTMLElement>();
    for (const tile of current.sourceNodes) {
        for (let node: HTMLElement | null = tile; node && !checked.has(node); node = node.parentElement) {
            checked.add(node);
            observer.observe(node, { attributes: true, attributeFilter: ["style", "class", "hidden"] });
            if (node === current.root) break;
        }
    }
    current.visualObserver = observer;
}

function capture(event: MouseEvent | KeyboardEvent) {
    if (reduced() || event.defaultPrevented || !(event.target instanceof Element)) return;
    if ("button" in event ? event.button !== 0 : event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
    const hit = event.target.closest<HTMLElement>(tile);
    const root = hit?.closest<HTMLElement>(call);
    const key = hit?.dataset.glideTile;
    if (!root || !key || typeof hit.animate !== "function") return;
    const control = event.target.closest(overlayControl);
    if (control && hit.contains(control)) return;
    const toGrid = hit.matches(focus);
    const before = layout(root, toGrid ? key : undefined, toGrid || !!hit.closest(rail));
    if (before?.tiles.get(key) !== hit) return;

    const source = new Map<string, Bounds>();
    const sourceNodes: HTMLElement[] = [];
    const userSizes = new Map<string, UserSizes>();
    for (const [id, element] of before.tiles) {
        const box = readBounds(element);
        if (box) {
            source.set(id, box);
            sourceNodes.push(element);
            if (isUser(id)) userSizes.set(id, readUserSizes(element));
        }
    }
    if (!source.has(key)) return;
    const camera = isUser(key) && !!userLayer(hit, cameraRenderer);

    disarm();
    cancelAnimation();
    if (!marked) {
        marked = true;
        document.documentElement.setAttribute(guard, "");
    }
    const observer = new MutationObserver(() => settled(current));
    const current: Pending = {
        root, key, toGrid, stream: !toGrid && isStream(key), source, sourceNodes, userSizes, camera, observer,
        timeout: window.setTimeout(() => {
            settled(current);
            if (pending === current) disarm();
        }, 330)
    };
    pending = current;
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-glide-tile"] });
    if (current.stream) watchDeparture(current);
}

export function hasActiveFocusFlights() {
    return animations.size > 0;
}

export function isFocusMotionBusy() {
    return pending !== undefined || hasActiveFocusFlights();
}

function abortTransition() {
    disarm();
    cancelAnimation();
}

function updateMotionPreference() {
    if (reduced()) abortTransition();
    document.documentElement.toggleAttribute(guard, marked || AccessibilityStore?.useReducedMotion === true);
}

export function start() {
    if (systemMotion) return;
    systemMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    releaseShare = listenForLocalShareStart(updateMotionPreference);
    accessibility = AccessibilityStore;
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
    window.addEventListener("resize", abortTransition);
    systemMotion.addEventListener("change", updateMotionPreference);
    accessibility?.addChangeListener(updateMotionPreference);
    updateMotionPreference();
}

export function stop() {
    releaseShare?.(); releaseShare = undefined;
    marked = false;
    document.removeEventListener("click", capture, true);
    document.removeEventListener("keydown", capture, true);
    window.removeEventListener("resize", abortTransition);
    systemMotion?.removeEventListener("change", updateMotionPreference);
    accessibility?.removeChangeListener(updateMotionPreference);
    accessibility = undefined;
    systemMotion = undefined;
    abortTransition();
    document.documentElement.removeAttribute(guard);
}
