import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

const dialogSelector = ".carouselModal_7QK1F9";
const viewerImage = ".mediaContainer_ELGJ1P .imageWrapper.media__CdFCR";
const closeButton = ".closeButton_QGyCSa";
const thumbSelector = ".imageWrapper";
const rowSelector = "li.messageListItem_SY_P2T";
const accessories = "[id^='message-accessories-']";
const scroller = ".scroller_8AE1Qq,.scroller_UU236g";
const protectedMedia = "video,canvas,iframe,object,embed,[class*='spoilerContent_'],[class*='hiddenSpoiler'],"
    + "[class*='embedWrapper_'],[class*='embedMedia_'],[class*='embedFull_'],.obscureWrapper_ELGJ1P";
const hosts = new Set(["cdn.discordapp.com", "media.discordapp.net", "cdn.discord.com", "media.discord.com"]);
const openWindowMs = 410;
const easing = "cubic-bezier(.27,.65,.26,1)";

type Box = { x: number; y: number; w: number; h: number; };
type Pose = { box: Box; xCrop: number; yCrop: number; };
type Key = { id: string; png: boolean; };
type Thumbnail = { wrap: HTMLElement; img: HTMLImageElement; key: Key; box: Box; scroll: HTMLElement; row: string; };
type Viewer = { root: HTMLElement; wrap: HTMLElement; img: HTMLImageElement; };
type Open = { source: Thumbnail; since: number; route: string; };
type Exit = { from: Pose; since: number; duration: number; explicit: boolean; };
type Session = {
    source: Thumbnail;
    viewer: Viewer;
    route: string;
    exit?: Exit;
    interrupted?: boolean;
};
type Flight = { effect: Animation; from: Pose; to: Pose; kind: "opening" | "closing" | "thumb"; };
type EntryNavigation = EventTarget;

let running = false;
let media: MediaQueryList | undefined;
let navigation: EntryNavigation | undefined;
let pending: Open | undefined;
let session: Session | undefined;
let flight: Flight | undefined;
let movingThumb: Thumbnail | undefined;
let watcher: MutationObserver | undefined;
let frame: number | undefined;
let timer: number | undefined;

function reduced() {
    return media?.matches === true || AccessibilityStore?.useReducedMotion === true
        || document.documentElement.classList.contains("reduce-motion");
}

function route() {
    return location.pathname + location.search + location.hash;
}

function readBox(node: HTMLElement): Box | undefined {
    if (!node.isConnected) return;
    const { x, y, width: w, height: h } = node.getBoundingClientRect();
    if ([x, y, w, h].every(Number.isFinite) && w >= 16 && h >= 16) return { x, y, w, h };
}

function intersection(a: Box, b: Box): Box | undefined {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
    const w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
    if (w >= 16 && h >= 16) return { x, y, w, h };
}

function inViewport(box: Box) {
    return box.x >= -2 && box.y >= -2
        && box.x + box.w <= window.innerWidth + 2 && box.y + box.h <= window.innerHeight + 2;
}

function imageKey(img: HTMLImageElement): Key | undefined {
    // No alternative URL is loaded or retained. This is the identity of the
    // image Discord has actually displayed, not a walk through its message data.
    if (!img.complete || img.naturalWidth < 2 || img.naturalHeight < 2
        || !img.currentSrc || img.hasAttribute("srcset") || img.closest("picture")) return;
    try {
        const url = new URL(img.currentSrc);
        if (url.protocol !== "https:" || !hosts.has(url.hostname)) return;
        const path = /^\/attachments\/(\d{17,20})\/(\d{17,20})\/[^/]+\.(jpe?g|png)$/i.exec(url.pathname);
        if (!path || url.searchParams.get("animated") === "true" || url.searchParams.get("animated") === "1") return;
        const png = path[3].toLowerCase() === "png";
        // Animated PNG is possible. Only pair PNG surfaces when Discord's
        // image renderer selected its lossless still WebP in both places.
        if (png && (url.searchParams.get("format") !== "webp" || url.searchParams.get("quality") !== "lossless")) return;
        return { id: path[1] + "/" + path[2], png };
    } catch { }
}

function sameKey(first: Key, other: Key | undefined) {
    return first.id === other?.id && first.png === other.png;
}

function centerFit(box: Box, img: HTMLImageElement) {
    const { objectFit, objectPosition, visibility, opacity } = window.getComputedStyle(img);
    if (visibility !== "visible" || Number(opacity) <= .05 || objectPosition !== "50% 50%") return;
    const aspect = img.naturalWidth / img.naturalHeight;
    if (Math.abs(box.w / box.h / aspect - 1) < .02 || objectFit === "cover") return box;
    if (objectFit !== "contain" && objectFit !== "scale-down") return;
    const w = Math.min(box.w, box.h * aspect), h = w / aspect;
    return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

function readThumb(wrap: HTMLElement, expected?: Key): Thumbnail | undefined {
    const row = wrap.closest<HTMLElement>(rowSelector);
    const clip = wrap.closest<HTMLElement>(scroller);
    if (!row || !clip || !wrap.closest(accessories) || wrap.closest(protectedMedia)
        || wrap.querySelector(protectedMedia) || wrap.closest(dialogSelector)) return;
    const listId = /^chat-messages-(\d{17,20})-(\d{17,20})$/.exec(row.id);
    if (!listId || wrap.closest(accessories)?.id !== `message-accessories-${listId[2]}`) return;
    const wrapBox = readBox(wrap), clipBox = readBox(clip);
    if (!wrapBox || !clipBox || !inViewport(wrapBox)) return;
    const clipped = intersection(wrapBox, clipBox);
    if (!clipped || clipped.w + 2 < wrapBox.w || clipped.h + 2 < wrapBox.h) return;

    let pair: Thumbnail | undefined;
    for (const img of wrap.querySelectorAll("img")) {
        const rawBox = readBox(img);
        const key = rawBox && imageKey(img);
        if (!rawBox || !key || !key.id.startsWith(listId[1] + "/") || (expected && !sameKey(expected, key))) continue;
        const visible = centerFit(rawBox, img);
        const box = visible && intersection(visible, wrapBox);
        if (!box || pair) return;
        pair = { wrap, img, key, box, scroll: clip, row: row.id };
    }
    return pair;
}

function resolveThumb(source: Thumbnail): Thumbnail | undefined {
    const direct = readThumb(source.wrap, source.key);
    if (direct?.row === source.row) return direct;
    // A native virtualized list can remount the same message. Look only in
    // that exact visible row, and discard an ambiguous match.
    const row = document.getElementById(source.row);
    if (!row?.matches(rowSelector)) return;
    let found: Thumbnail | undefined;
    for (const wrap of row.querySelectorAll<HTMLElement>(thumbSelector)) {
        const candidate = readThumb(wrap, source.key);
        if (!candidate) continue;
        if (found) return;
        found = candidate;
    }
    return found;
}

function readViewer(root: HTMLElement, key: Key): Viewer | undefined {
    const wraps = root.querySelectorAll<HTMLElement>(viewerImage);
    if (wraps.length !== 1) return;
    const wrap = wraps[0];
    if (wrap.closest(protectedMedia) || wrap.querySelector(protectedMedia) || !readBox(wrap)) return;
    let found: HTMLImageElement | undefined;
    for (const img of wrap.querySelectorAll("img")) {
        if (!readBox(img) || !sameKey(key, imageKey(img))) continue;
        if (found) return;
        found = img;
    }
    return found ? { root, wrap, img: found } : undefined;
}

function whole(box: Box): Pose {
    return { box, xCrop: 0, yCrop: 0 };
}

function cover(photo: Box, viewport: Box): Pose {
    const scale = Math.max(viewport.w / photo.w, viewport.h / photo.h);
    const w = photo.w * scale, h = photo.h * scale;
    return {
        box: { x: viewport.x + (viewport.w - w) / 2, y: viewport.y + (viewport.h - h) / 2, w, h },
        xCrop: 50 * (1 - viewport.w / w), yCrop: 50 * (1 - viewport.h / h)
    };
}

function progress(effect: Animation) {
    if (effect.playState === "finished") return 1;
    return effect.effect?.getComputedTiming().progress ?? 0;
}

function mix(from: Pose, to: Pose, p: number, actual?: Box): Pose {
    const at = (a: number, b: number) => a + (b - a) * p;
    const a = from.box, b = to.box;
    return {
        box: actual ?? { x: at(a.x, b.x), y: at(a.y, b.y), w: at(a.w, b.w), h: at(a.h, b.h) },
        xCrop: at(from.xCrop, to.xCrop), yCrop: at(from.yCrop, to.yCrop)
    };
}

function targetFrame(pose: Pose, base: Box, sx: number, sy: number): Keyframe {
    const { box, xCrop, yCrop } = pose;
    return {
        transformOrigin: "0 0",
        translate: `${(box.x - base.x) / sx}px ${(box.y - base.y) / sy}px`,
        scale: `${box.w / base.w} ${box.h / base.h}`,
        clipPath: `inset(${yCrop}% ${xCrop}%)`
    };
}

function cancelFlight() {
    const previous = flight;
    flight = undefined;
    movingThumb = undefined;
    previous?.effect.cancel();
}

function begin(target: HTMLElement, keys: Keyframe[], duration: number, kind: Flight["kind"], from: Pose, to: Pose) {
    try {
        const effect = target.animate(keys, { duration, easing });
        const tick = document.timeline.currentTime;
        if (typeof tick === "number") effect.startTime = tick;
        const next = { effect, from, to, kind };
        flight = next;
        const finish = () => {
            if (flight === next) {
                flight = undefined;
                if (kind === "thumb") movingThumb = undefined;
                if (!session && !pending) releaseWatcher();
            }
        };
        void effect.finished.then(finish, finish);
        return next;
    } catch { }
}

function moveViewer(viewer: Viewer, from: Pose, to: Pose, duration: number, kind: "opening" | "closing") {
    const base = readBox(viewer.wrap);
    if (!base || !viewer.wrap.offsetWidth || !viewer.wrap.offsetHeight) return;
    const { translate, scale, clipPath, transform } = window.getComputedStyle(viewer.wrap);
    if (translate !== "none" || scale !== "none" || clipPath !== "none" || transform !== "none") return;
    const sx = base.w / viewer.wrap.offsetWidth, sy = base.h / viewer.wrap.offsetHeight;
    if (sx <= .45 || sy <= .45 || sx > 1.15 || sy > 1.15 || Math.abs(sx / sy - 1) > .05) return;
    begin(viewer.wrap, [targetFrame(from, base, sx, sy), targetFrame(to, base, sx, sy)], duration, kind, from, to);
}

function viewportFixed(host: HTMLElement) {
    // Avoid turning a native image into a fixed child of an already-transformed
    // ancestor, an inline resize animation, or a paint-containing chat layer.
    for (let node = host.parentElement; node; node = node.parentElement) {
        const s = window.getComputedStyle(node);
        if (s.transform !== "none" || s.translate !== "none" || s.scale !== "none" || s.rotate !== "none"
            || s.perspective !== "none" || s.filter !== "none" || s.backdropFilter !== "none"
            || /paint|layout|strict|content/.test(s.contain) || s.contentVisibility === "auto"
            || /transform|translate|scale|filter|perspective|contain/.test(s.willChange)) return false;
    }
    return true;
}

function moveThumbnail(thumb: Thumbnail, from: Pose, duration: number) {
    const { img, scroll, wrap } = thumb;
    // The native renderer reserves the image box via explicit height or aspect
    // ratio. Only that already-decoded leaf is borrowed; its DOM parent stays.
    const wrapStyle = window.getComputedStyle(wrap), parent = img.parentElement;
    if (!parent || !viewportFixed(img)
        || (wrap.style.height === "" && wrapStyle.aspectRatio === "auto" && parent.style.aspectRatio === "")) return;
    if (!inViewport(from.box)) return;
    const to = cover(from.box, thumb.box);
    const base = from.box;
    const reserve = readBox(wrap);
    const scrollTop = scroll.scrollTop;
    const scrollHeight = scroll.scrollHeight;
    if (!reserve) return;
    const fixed: Keyframe = {
        position: "fixed", left: `${base.x}px`, top: `${base.y}px`,
        width: `${base.w}px`, height: `${base.h}px`,
        insetInlineEnd: "auto", insetBlockEnd: "auto", margin: "0", padding: "0", border: "0",
        minWidth: "0px", minHeight: "0px", maxWidth: "none", maxHeight: "none",
        objectFit: "contain", objectPosition: "50% 50%", zIndex: "3", pointerEvents: "none"
    };
    const effect = begin(img, [
        { ...fixed, ...targetFrame(from, base, 1, 1) },
        { ...fixed, ...targetFrame(to, base, 1, 1) }
    ], duration, "thumb", from, to);
    if (!effect) return;
    const still = readBox(wrap), image = readBox(img);
    // Verify the live flow and the first pose in the same task, before paint.
    if (!still || !image || Math.abs(still.w - reserve.w) > .75 || Math.abs(still.h - reserve.h) > .75
        || Math.abs(still.y - reserve.y) > .75 || scrollTop !== scroll.scrollTop || scrollHeight !== scroll.scrollHeight
        || Math.abs(image.x - base.x) > 3 || Math.abs(image.y - base.y) > 3
        || Math.abs(image.w - base.w) > 3 || Math.abs(image.h - base.h) > 3) cancelFlight();
    else movingThumb = thumb;
}

function releaseWatcher() {
    watcher?.disconnect();
    watcher = undefined;
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
}

function reset() {
    pending = undefined;
    session = undefined;
    cancelFlight();
    releaseWatcher();
}

function schedule() {
    if (frame === undefined) frame = window.requestAnimationFrame(update);
}

function bind(root?: HTMLElement) {
    watcher?.disconnect();
    watcher = new MutationObserver(schedule);
    if (!root) {
        watcher.observe(document.getElementById("app-mount") ?? document.body, { childList: true, subtree: true });
        return;
    }

    watcher.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "class", "aria-hidden"] });
    // The native modal manager may remove a portal or one of its outer wrappers.
    for (let node = root.parentElement; node; node = node.parentElement) watcher.observe(node, { childList: true });
}

function expire(ms: number, fn: () => void) {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
        timer = undefined;
        fn();
    }, ms);
}

function visiblePose(s: Session): Pose | undefined {
    const box = readBox(s.viewer.wrap);
    if (!box) return;
    return flight && (flight.kind === "opening" || flight.kind === "closing")
        ? mix(flight.from, flight.to, progress(flight.effect), box)
        : whole(box);
}

function mayClose(s: Session) {
    if (s.interrupted || s.route !== route()) return;
    const viewer = readViewer(s.viewer.root, s.source.key);
    const thumb = resolveThumb(s.source);
    if (!viewer || viewer.wrap !== s.viewer.wrap || !thumb
        || window.getComputedStyle(viewer.wrap.parentElement ?? viewer.wrap).cursor === "zoom-out") return;
    return thumb;
}

function askClose() {
    const s = session;
    if (!s || s.exit || !s.viewer.root.isConnected) return;
    const thumb = mayClose(s);
    if (!thumb) return;
    const from = visiblePose(s);
    if (!from) return;
    s.exit = { from, since: performance.now(), duration: getMotionDuration(200), explicit: true };
    schedule();
}

function update() {
    frame = undefined;
    if (!running || reduced() || document.hidden) return reset();

    if (pending) {
        const p = pending;
        if (p.route !== route() || performance.now() - p.since >= openWindowMs) return reset();
        const panels = document.querySelectorAll<HTMLElement>(dialogSelector);
        if (panels.length !== 1) return;
        const viewer = readViewer(panels[0], p.source.key);
        const base = viewer && readBox(viewer.wrap);
        if (!viewer || !base) return;
        const thumb = resolveThumb(p.source);
        if (!thumb) return reset();

        pending = undefined;
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
        const to = whole(base);
        session = { source: thumb, viewer, route: p.route };
        moveViewer(viewer, cover(base, thumb.box), to, getMotionDuration(270), "opening");
        bind(viewer.root);
        return;
    }

    const s = session;
    if (!s) {
        if (!flight) releaseWatcher();
        return;
    }
    if (s.route !== route()) return reset();
    if (!s.viewer.root.isConnected) {
        const exit = s.exit;
        const nativeReplacement = document.querySelector(dialogSelector);
        const fresh = exit && !s.interrupted && !nativeReplacement && resolveThumb(s.source);
        const was = exit && flight?.kind === "closing"
            ? mix(flight.from, flight.to, progress(flight.effect))
            : exit?.from;
        const remaining = exit && exit.duration - (performance.now() - exit.since);
        reset();
        if (fresh && was && remaining !== undefined && remaining >= 55
            && Math.max(Math.abs(was.box.x - fresh.box.x), Math.abs(was.box.y - fresh.box.y),
            Math.abs(was.box.w - fresh.box.w), Math.abs(was.box.h - fresh.box.h)) > 12) {
            moveThumbnail(fresh, was, remaining);
        }
        return;
    }

    const viewer = readViewer(s.viewer.root, s.source.key);
    if (!viewer || viewer.img !== s.viewer.img || viewer.wrap !== s.viewer.wrap) {
        // Slideshow/replacements use Discord's own navigation. Never fly to
        // a different attachment or retain the previous image across a change.
        return reset();
    }

    if (s.exit) {
        if (!s.exit.explicit) return;
        s.exit.explicit = false;
        const thumb = mayClose(s);
        if (!thumb) { s.exit = undefined; return; }
        cancelFlight();
        moveViewer(viewer, s.exit.from, cover(s.exit.from.box, thumb.box), s.exit.duration, "closing");
        // A native close may be consumed by something else (such as a menu).
        // If still open, remove our effect and keep the original viewer.
        expire(s.exit.duration + 170, () => {
            if (session === s && s.viewer.root.isConnected) {
                s.exit = undefined;
                cancelFlight();
            }
        });
    }
}

function capture(event: MouseEvent | KeyboardEvent) {
    if (reduced() || event.defaultPrevented || !(event.target instanceof Element)) return;
    const target = event.target;
    if ("button" in event) {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        if (session && (target === session.viewer.root || (() => {
            const close = target.closest(closeButton);
            return close && session?.viewer.root.contains(close);
        })())) return askClose();
    } else {
        if (event.repeat || event.isComposing) return;
        if (event.key === "Escape") {
            if (!document.querySelector('[role="menu"]:not([aria-hidden="true"])')) askClose();
            return;
        }
        if (event.key !== "Enter" && event.key !== " ") return;
    }
    if (document.querySelector(dialogSelector)) return;
    const wrap = target.closest<HTMLElement>(thumbSelector);
    if (!wrap || target.closest("button,[role='menuitem'],input")) return;
    const source = readThumb(wrap);
    if (!source) return;
    if (pending?.source.wrap === wrap && sameKey(pending.source.key, source.key)) return;
    reset();
    pending = { source, route: route(), since: performance.now() };
    bind();
    expire(openWindowMs, reset);
    schedule();
}

function loaded(event: Event) {
    if (pending && event.target instanceof HTMLImageElement && event.target.closest(dialogSelector)) schedule();
}

function interaction(event: Event) {
    if (!(event.target instanceof Element)) return;
    if (session && session.viewer.wrap.contains(event.target)) {
        // Let Discord handle pinch/zoom/pan immediately, without a transform
        // that is still in flight. Its selected image and controls stay native.
        session.interrupted = true;
        cancelFlight();
    } else if (flight?.kind === "thumb") {
        cancelFlight();
        if (!pending && !session) releaseWatcher();
    }
}

function scrolled(event: Event) {
    const target = event.target;
    if (target === movingThumb?.scroll || target === pending?.source.scroll) return reset();
    if (session?.exit && target === session.source.scroll) {
        session.interrupted = true;
        cancelFlight();
    }
}

function updateMotionPreference() {
    if (reduced() || document.hidden) reset();
}

export function startImageViewerMotion() {
    if (running) return;
    running = true;
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    navigation = (window as Window & { navigation?: EntryNavigation; }).navigation;
    media.addEventListener("change", updateMotionPreference);
    AccessibilityStore?.addChangeListener(updateMotionPreference);
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
    document.addEventListener("load", loaded, true);
    document.addEventListener("pointerdown", interaction, true);
    document.addEventListener("wheel", interaction, { capture: true, passive: true });
    document.addEventListener("visibilitychange", updateMotionPreference);
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    window.addEventListener("resize", reset);
    window.addEventListener("popstate", reset);
    window.addEventListener("hashchange", reset);
    navigation?.addEventListener("currententrychange", reset);
}

export function stopImageViewerMotion() {
    if (!running) return;
    running = false;
    media?.removeEventListener("change", updateMotionPreference);
    media = undefined;
    AccessibilityStore?.removeChangeListener(updateMotionPreference);
    document.removeEventListener("click", capture, true);
    document.removeEventListener("keydown", capture, true);
    document.removeEventListener("load", loaded, true);
    document.removeEventListener("pointerdown", interaction, true);
    document.removeEventListener("wheel", interaction, true);
    document.removeEventListener("visibilitychange", updateMotionPreference);
    document.removeEventListener("scroll", scrolled, true);
    window.removeEventListener("resize", reset);
    window.removeEventListener("popstate", reset);
    window.removeEventListener("hashchange", reset);
    navigation?.removeEventListener("currententrychange", reset);
    navigation = undefined;
    reset();
}
