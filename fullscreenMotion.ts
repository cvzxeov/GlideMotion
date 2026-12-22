import { findStore } from "@webpack";
import { AccessibilityStore, ChannelRTCStore, ChannelStore, FluxDispatcher, SelectedChannelStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isLocalShareStarting, listenForLocalShareStart } from "./localShareStartup";
import { hasActiveFocusFlights } from "./motion";
import { motionBlurFrames } from "./motionBlur";

const wrapperSelector = ".wrapper_hbKzX7.video_hbKzX7:not(.popout_hbKzX7, .poppedOut_hbKzX7)";
const callSelector = ".callContainer_hbKzX7";
const streamSelector = ".videoWrapperAnimated_QKgWuD .focusedVideo_QKgWuD[data-glide-tile]";
const fullscreenClass = "fullScreen_hbKzX7";
const handoffWindow = () => Math.max(480, getMotionDuration(450));
const pipVideo = ".pictureInPictureWindow_69M0s9 .pictureInPictureVideo_qOjco6";
const fullscreenControl = ".rightTrayIcon_hbKzX7";
// Native FullscreenEnterIcon/FullscreenExitIcon. Other right-tray controls share the same class.
const fullscreenIcon = 'path[d^="M4 6c0-1.1.9-2 2-2h3"], path[d^="M8 6a2 2 0 0 1-2 2H3"]';
const cameraSurface = ".videoWrapper_7NOr2f :is(video, canvas), .videoWrapper_7NOr2f > .video_rfWwnu:not(.previewWrapper_rfWwnu)";

type Bounds = Pick<DOMRect, "x" | "y" | "width" | "height">;
type Frame = { element: HTMLElement; key: string; box: Bounds; };
type Flight = {
    from: Bounds;
    to: Frame;
    effect: Animation;
    accent?: Animation;
    transform: KeyframeEffect;
    end: number;
    anchor: number;
};
type View = {
    wrapper: HTMLElement;
    call: HTMLElement;
    channel: string;
    fullscreen: boolean;
    minimum: boolean;
    snapshot?: { at: number; frame: Frame; };
    nativeFullscreen: boolean;
    modes: MutationObserver;
    scene: MutationObserver;
    sizing?: ResizeObserver;
    measured?: HTMLElement;
    baseline?: Frame;
    handoff?: { from: Frame; expires: number; accented?: boolean; };
    probe?: number;
    resizeFrame?: number;
    flight?: Flight;
};

let releaseShare: (() => void) | undefined;
let osMotion: MediaQueryList | undefined;
let view: View | undefined;
let rebindFrame: number | undefined;

function reduced() {
    return isLocalShareStarting() || osMotion?.matches === true || AccessibilityStore?.useReducedMotion === true;
}

function sourceKey(element: HTMLElement) {
    const key = element.dataset.glideTile;
    if (!key) return;
    if (/^\[(?:0|"stream"),/i.test(key)) return key;
    // Native USER camera branch, never an animated avatar or a stream preview.
    if (/^\[(?:2|"user"),/i.test(key) && element.querySelector(cameraSurface)) return key;
}

function target(call: HTMLElement) {
    const tiles = [...call.querySelectorAll<HTMLElement>(streamSelector)].filter(sourceKey);
    return tiles.length === 1 ? tiles[0] : undefined;
}

function bounds(element: HTMLElement): Bounds | undefined {
    const { x, y, width, height } = element.getBoundingClientRect();
    if (width >= 24 && height >= 24 && [x, y, width, height].every(Number.isFinite)) return { x, y, width, height };
}

function frame(current: View): Frame | undefined {
    const element = target(current.call);
    const key = element && sourceKey(element);
    if (!element || !key) {
        if (current.measured) current.sizing?.unobserve(current.measured);
        current.measured = undefined;
        return;
    }
    if (current.measured !== element) {
        if (current.measured) current.sizing?.unobserve(current.measured);
        current.measured = element;
        current.sizing?.observe(element);
    }
    const box = bounds(element);
    if (box) return { element, key, box };
}

function closeFlight(current: View) {
    current.flight?.accent?.cancel();
    current.flight?.effect.cancel();
    current.flight = undefined;
}

function disconnect() {
    if (!view) return;
    closeFlight(view);
    if (view.probe !== undefined) window.cancelAnimationFrame(view.probe);
    if (view.resizeFrame !== undefined) window.cancelAnimationFrame(view.resizeFrame);
    view.modes.disconnect();
    view.scene.disconnect();
    view.sizing?.disconnect();
    view = undefined;
}

function sameBox(a: Bounds, b: Bounds) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height)) < 2;
}

function keyframes(from: Bounds, to: Bounds, anchor = 0, pip = false): Keyframe[] | undefined {
    const sx = from.width / to.width, sy = from.height / to.height;
    const limit = pip ? 20 : 6;
    if (sx < 1 / limit || sy < 1 / limit || sx > limit || sy > limit) return;
    const dx = from.x - to.x, dy = from.y - to.y;
    if (Math.abs(dx) > window.innerWidth * 1.2 || Math.abs(dy) > window.innerHeight * 1.2) return;
    const first = { offset: 0, transformOrigin: "0 0", translate: dx + "px " + dy + "px", scale: sx + " " + sy };
    const last = { offset: 1, transformOrigin: "0 0", translate: "0px 0px", scale: "1 1" };
    return anchor > 0 ? [first, { ...first, offset: anchor }, last] : [first, last];
}

function fullscreenAccent(current: View, from: Bounds, to: Bounds, clock: CSSNumberish | null, duration: number) {
    // Animate the tiny native arrow control, not the stream, camera, or their ancestors.
    const handoff = current.handoff;
    if (!handoff || handoff.accented) return;
    const arrow = current.call.querySelector<HTMLElement>(fullscreenControl + ":has(" + fullscreenIcon + ")");
    if (!arrow || arrow.textContent?.trim()) return;
    const distance = Math.max(Math.hypot(to.x - from.x, to.y - from.y), Math.hypot(to.width - from.width, to.height - from.height) / 2);
    const frames = motionBlurFrames(arrow, distance, .85);
    if (!frames) return;
    try {
        const accent = arrow.animate(frames, { duration, easing: "cubic-bezier(0.25, 0.16, 0.24, 1)" });
        if (typeof clock === "number") accent.startTime = clock;
        handoff.accented = true;
        return accent;
    } catch { }
}

function launch(current: View, from: Bounds, to: Frame) {
    const frames = keyframes(from, to.box);
    if (!frames || typeof to.element.animate !== "function") return;

    try {
        const duration = getMotionDuration(300);
        const effect = to.element.animate(frames, { duration, easing: "cubic-bezier(0.25, 0.16, 0.24, 1)" });
        const transform = effect.effect;
        if (!(transform instanceof KeyframeEffect)) {
            effect.cancel();
            return;
        }
        const now = document.timeline.currentTime;
        if (typeof now === "number") effect.startTime = now;
        const accent = fullscreenAccent(current, from, to.box, now, duration);
        const flight = current.flight = { from, to, effect, accent, transform, end: performance.now() + duration, anchor: 0 };
        const finish = () => {
            if (view !== current || current.flight !== flight) return;
            flight.accent?.cancel();
            current.flight = undefined;
            // A late position-only commit can land at the end of the effect.
            // Its last painted target, not a fresh possibly shifted read, is the next source.
            current.baseline = flight.to;
        };
        void effect.finished.then(finish, finish);
    } catch { }
}

function displayed(flight: Flight, progress = flight.transform.getComputedTiming().progress ?? flight.anchor): Bounds {
    const { from, to, anchor } = flight;
    const local = Math.min(1, Math.max(0, (progress - anchor) / (1 - anchor)));
    const lerp = (a: number, b: number) => a + (b - a) * local;
    return {
        x: lerp(from.x, to.box.x), y: lerp(from.y, to.box.y),
        width: lerp(from.width, to.box.width), height: lerp(from.height, to.box.height)
    };
}

function retarget(current: View, flight: Flight) {
    const progress = flight.transform.getComputedTiming().progress ?? flight.anchor;
    const shown = displayed(flight, progress);
    const actual = bounds(flight.to.element);
    if (!actual) return;
    // Remove only our own current transform from the measured box. The first
    // unpainted native resize may arrive after the fullscreen class, and native
    // call layout can resize more than once while the same stream is displayed.
    const expected = flight.to.box;
    const layout = {
        x: actual.x - (shown.x - expected.x), y: actual.y - (shown.y - expected.y),
        width: actual.width * expected.width / shown.width, height: actual.height * expected.height / shown.height
    };
    if (sameBox(layout, expected)) return;
    const reversing = (["x", "y", "width", "height"] as const).some(axis => {
        const before = expected[axis] - shown[axis], after = layout[axis] - shown[axis];
        return Math.abs(before) >= 6 && Math.abs(after) >= 6 && before * after < 0;
    });
    // A genuine second layout step (e.g. the sidebar moved first, then the
    // stream grew) gets its own ease. Compressing that growth into the tail of
    // the already-eased translation can cover a third of its width in one frame.
    const largeStep = Math.max(Math.abs(expected.width - layout.width), Math.abs(expected.height - layout.height),
        Math.abs(expected.x - layout.x), Math.abs(expected.y - layout.y)) >= 40;
    const frames = !reversing && !largeStep && progress < 0.985 && flight.end - performance.now() > 55 ? keyframes(shown, layout, progress) : undefined;
    if (frames) {
        try {
            // Keep the original animation and clock. The current eased
            // progress becomes a new anchor at the already visible geometry.
            flight.transform.setKeyframes(frames);
            flight.from = shown;
            flight.to = { ...flight.to, box: layout };
            flight.anchor = progress;
            return;
        } catch { }
    }
    // Don't snap to an unrelated late destination in the last frames, or run a
    // real reversal on the last few milliseconds of the previous animation.
    closeFlight(current);
    const next = { ...flight.to, box: layout };
    current.baseline = next;
    if (current.handoff) current.handoff.from = next;
    if (!sameBox(shown, layout)) launch(current, shown, next);
}

function watchHandoff(current: View) {
    if (current.probe !== undefined || !current.handoff || document.hidden) return;
    current.probe = window.requestAnimationFrame(() => {
        current.probe = undefined;
        if (view !== current || !current.handoff) return;
        // ResizeObserver does not notify when a sidebar only translates the call.
        // Sample before paint, and only in the short real fullscreen transaction.
        update(current, true);
        if (view === current && current.handoff) watchHandoff(current);
    });
}

function rememberIntent(current: View, input = false) {
    if (reduced() || hasActiveFocusFlights()) return;
    const from = current.flight ? { ...current.flight.to, box: displayed(current.flight) }
        : input ? frame(current) ?? current.baseline
            : current.snapshot && performance.now() - current.snapshot.at < 580 ? current.snapshot.frame : current.baseline;
    current.snapshot = undefined;
    if (!current.handoff && !from) return;
    if (current.handoff) current.handoff.expires = performance.now() + handoffWindow();
    else if (from) current.handoff = { from, expires: performance.now() + handoffWindow() };
    watchHandoff(current);
}

function currentNativeFullscreen(current: View) {
    return document.fullscreenElement?.contains(current.wrapper) === true;
}

function update(current: View, geometryChanged = false) {
    if (view !== current) return;
    if (!current.wrapper.isConnected || !current.call.isConnected || !current.wrapper.matches(wrapperSelector)) {
        disconnect();
        scheduleRebind();
        return;
    }
    const nextMode = current.wrapper.classList.contains(fullscreenClass);
    const nativeFullscreen = currentNativeFullscreen(current);
    const minimum = current.wrapper.classList.contains("minimum_hbKzX7");
    if (reduced() || hasActiveFocusFlights()) {
        closeFlight(current);
        current.fullscreen = nextMode;
        current.nativeFullscreen = nativeFullscreen;
        current.minimum = minimum;
        current.handoff = current.baseline = undefined;
        return;
    }

    // Discord changes the React call layout and fullscreen #app-mount as
    // separate commits. Either may happen first; never discard the old rectangle
    // just because the other signal has not arrived yet.
    if (!ticket && !travel && (nativeFullscreen !== current.nativeFullscreen || nextMode !== current.fullscreen || minimum !== current.minimum)) rememberIntent(current);
    current.minimum = minimum;
    current.nativeFullscreen = nativeFullscreen;
    current.fullscreen = nextMode;
    if (current.handoff && performance.now() > current.handoff.expires) current.handoff = undefined;

    if (current.flight) {
        const flight = current.flight;
        const live = target(current.call);
        if (live === flight.to.element && sourceKey(live) === flight.to.key) {
            if (geometryChanged) retarget(current, flight);
            if (current.handoff && current.flight) current.handoff.from = current.flight.to;
            return;
        }
        // React may replace the outer tile while keeping the same video source.
        // The surviving visual rectangle is the interpolated one, not its endpoint.
        if (current.handoff) current.handoff.from = { ...flight.to, box: displayed(flight) };
        closeFlight(current);
    }

    const next = frame(current);
    const ongoing = current.handoff;
    if (ongoing && next) {
        if (next.key !== ongoing.from.key) current.handoff = undefined;
        else if (!sameBox(ongoing.from.box, next.box)) {
            const old = ongoing.from;
            ongoing.from = next;
            current.baseline = next;
            launch(current, old.box, next);
            return;
        }
    }
    if (next || !ongoing) current.baseline = next;
}

function streamStructure(records: MutationRecord[]) {
    return records.some(record => record.type === "attributes" || [...record.addedNodes, ...record.removedNodes]
        .some(node => node instanceof Element && (node.matches(streamSelector) || !!node.querySelector(".focusedVideo_QKgWuD"))));
}

function queueSize(current: View) {
    // Never observe a replacement tile or retarget WAAPI inside native ResizeObserver delivery.
    if (view !== current || current.probe !== undefined || current.resizeFrame !== undefined || reduced()) return;
    current.resizeFrame = window.requestAnimationFrame(() => {
        current.resizeFrame = undefined;
        if (view === current && !reduced()) update(current, true);
    });
}

function bind(wrapper?: HTMLElement) {
    if (reduced()) { disconnect(); return; }
    const channel = SelectedChannelStore?.getVoiceChannelId();
    if (!channel || ChannelStore?.getChannel(channel)?.type === 13 || document.body.classList.contains("in-popout")) {
        disconnect();
        return;
    }
    if (!wrapper) {
        const wrappers = [...document.querySelectorAll<HTMLElement>("#app-mount " + wrapperSelector)]
            .filter(candidate => candidate.getClientRects().length > 0);
        if (wrappers.length !== 1) {
            disconnect();
            return;
        }
        wrapper = wrappers[0];
    }
    if (!wrapper.matches(wrapperSelector) || !wrapper.closest("#app-mount")) return;
    const call = wrapper.querySelector<HTMLElement>(callSelector);
    if (!call) return;
    if (view?.wrapper === wrapper && view.call === call && view.channel === channel) {
        update(view);
        return;
    }

    disconnect();
    const current: View = {
        wrapper, call, channel,
        fullscreen: wrapper.classList.contains(fullscreenClass),
        minimum: wrapper.classList.contains("minimum_hbKzX7"),
        nativeFullscreen: document.fullscreenElement?.contains(wrapper) === true,
        modes: new MutationObserver(() => update(current)),
        scene: new MutationObserver(records => { if (streamStructure(records)) update(current); }),
        sizing: typeof ResizeObserver === "function" ? new ResizeObserver(() => queueSize(current)) : undefined
    };
    view = current;
    current.modes.observe(wrapper, { attributes: true, attributeFilter: ["class"] });
    current.scene.observe(call, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-glide-tile"] });
    current.sizing?.observe(wrapper);
    current.sizing?.observe(call);
    update(current);
}

function scheduleRebind() {
    if (!osMotion || reduced() || rebindFrame !== undefined) return;
    rebindFrame = window.requestAnimationFrame(() => {
        rebindFrame = undefined;
        bind();
    });
}

type Origin = Pick<Frame, "key" | "box">;
type Trip = { from: Origin; fromPip: boolean; channel: string; destination?: string; monitor: MutationObserver; timer: number; frame?: number; };
let ticket: Trip | undefined;
let travel: { animation: Animation; node: HTMLElement; channel: string; path: string; pip: boolean; origin: Origin; destination: Bounds; } | undefined;
let lastRoute = "";
let memo: { frame: Frame; channel: string; path: string; pip: boolean; } | undefined;
let memoResize: ResizeObserver | undefined;
let memoMove: MutationObserver | undefined;
let releaseMemo: number | undefined;
let routeFrame: number | undefined;
let lateMemo: number | undefined;
let navigatorEvents: EventTarget | undefined;
let speakerStore: { getSpeaker?: (id: string) => string | null; } | null | undefined;
let lookupAfter = 0;

function pipSpeaker(channel: string) {
    // At most one lookup per transaction even if Discord has not loaded its PiP bundle.
    if (!speakerStore && performance.now() >= lookupAfter) {
        lookupAfter = performance.now() + 2000;
        try { speakerStore = findStore("VideoSpeakerStore"); } catch { }
    }
    return speakerStore?.getSpeaker?.(channel);
}

function endTrip() {
    if (!ticket) return;
    ticket.monitor.disconnect();
    clearTimeout(ticket.timer);
    if (ticket.frame !== undefined) cancelAnimationFrame(ticket.frame);
    ticket = undefined;
}

function stopTravel() {
    travel?.animation.cancel();
    travel = undefined;
}

function visibleMediaBox(element: HTMLElement | null | undefined) {
    if (!element?.isConnected || !element.getClientRects().length || getComputedStyle(element).visibility !== "visible"
        || element.closest("[aria-hidden='true'], [data-popout-root]")) return;
    const box = bounds(element);
    if (box && box.x < innerWidth && box.y < innerHeight && box.x + box.width > 0 && box.y + box.height > 0) return box;
}

function streamFrame(channel: string, pip: boolean, source?: HTMLElement): Frame | undefined {
    const app = document.getElementById("app-mount");
    if (!app) return;
    if (pip) {
        const choices = source ? [source] : [...app.querySelectorAll<HTMLElement>(pipVideo)].filter(node => visibleMediaBox(node));
        const el = choices.length === 1 ? choices[0] : undefined;
        const box = visibleMediaBox(el);
        if (!el || !box || !el.matches(pipVideo)) return;
        // The native VIDEO PiP renderer reads these same two stores (806911).
        // If identity is unknown, never fly a different speaker or an activity.
        const id = pipSpeaker(channel);
        const participant = id && ChannelRTCStore?.getParticipant(channel, id);
        if (!participant || participant.type !== 0 || !participant.id) return;
        return { element: el, key: JSON.stringify([participant.type, participant.id]), box };
    }
    const items = [...app.querySelectorAll<HTMLElement>(streamSelector)].filter(el => sourceKey(el)
        && /^\[(?:0|"stream"),/i.test(el.dataset.glideTile ?? "")
        && el.closest(wrapperSelector + ":not(.minimum_hbKzX7)") && visibleMediaBox(el));
    const el = items.length === 1 ? items[0] : undefined;
    const box = visibleMediaBox(el);
    if (el && box) return { element: el, key: el.dataset.glideTile!, box };
}

function pathKey(path = location.pathname) {
    const clean = path.replace(/\/+$/, "");
    const route = /^\/channels\/(@me|\d+)\/(\d+)(?:\/\d+)?$/.exec(clean);
    return route ? "/channels/" + route[1] + "/" + route[2] : clean;
}

function voicePath(path: string, id: string) {
    const match = /^\/channels\/(@me|\d+)\/(\d+)$/.exec(path);
    if (!match || match[2] !== id) return false;
    const c = ChannelStore?.getChannel(id);
    return !c?.guild_id || c.guild_id === match[1];
}

function forgetMemo() {
    memoResize?.disconnect(); memoMove?.disconnect();
    if (releaseMemo !== undefined) clearTimeout(releaseMemo);
    releaseMemo = memoResize = memoMove = memo = undefined;
}

function rememberMedia() {
    const id = SelectedChannelStore?.getVoiceChannelId(), path = pathKey();
    if (!id || reduced() || document.hidden) { forgetMemo(); return; }
    const pip = !voicePath(path, id);
    const frame = streamFrame(id, pip);
    if (!frame) return;
    if (memo?.frame.element === frame.element && memo.path === path && memo.channel === id) { memo.frame = frame; return; }
    forgetMemo();
    const item = memo = { frame, channel: id, path, pip };
    const geometry = () => {
        if (memo !== item) return;
        const b = visibleMediaBox(item.frame.element);
        // Keep only a brief last painted rectangle after native React unmounts before sending POP/ROUTE_CHANGED.
        if (!b) {
            if (releaseMemo === undefined) releaseMemo = window.setTimeout(forgetMemo, 420);
        } else if (pathKey() === path) {
            if (releaseMemo !== undefined) clearTimeout(releaseMemo);
            releaseMemo = undefined;
            item.frame.box = b;
        }
    };
    if (typeof ResizeObserver === "function") { memoResize = new ResizeObserver(geometry); memoResize.observe(frame.element); }
    const holder = pip && frame.element.closest(".pictureInPictureWindow_69M0s9");
    if (holder) { memoMove = new MutationObserver(geometry); memoMove.observe(holder, { attributes: true, attributeFilter: ["style", "class"] }); }
}

function refreshMemo() {
    if (lateMemo !== undefined) clearTimeout(lateMemo);
    // Native PiP can be mounted in a separate commit after the route, without a SelectedChannelStore change.
    if (osMotion && SelectedChannelStore?.getVoiceChannelId() && !document.hidden && !reduced())
        lateMemo = window.setTimeout(() => { lateMemo = undefined; rememberMedia(); }, 230);
}

function previousFrame(path: string, id: string, pip: boolean): Origin | undefined {
    const live = streamFrame(id, pip);
    if (live) return live;
    if (travel?.channel === id && travel.path === path && travel.pip === pip) {
        const progress = (travel.animation.effect as KeyframeEffect | null)?.getComputedTiming().progress;
        if (typeof progress === "number") {
            const a = travel.origin.box, b = travel.destination;
            const lerp = (old: number, next: number) => old + (next - old) * progress;
            return { key: travel.origin.key, box: { x: lerp(a.x, b.x), y: lerp(a.y, b.y), width: lerp(a.width, b.width), height: lerp(a.height, b.height) } };
        }
    }
    return memo?.channel === id && memo.path === path && memo.pip === pip ? memo.frame : undefined;
}

function settleTrip(job: Trip) {
    if (ticket !== job) return;
    if (reduced() || document.hidden || SelectedChannelStore?.getVoiceChannelId() !== job.channel) { endTrip(); return; }
    // A native PiP return or a different chat has actually committed, not merely been hovered/clicked.
    const path = pathKey();
    if (job.destination && job.destination !== path) return;
    const dest = streamFrame(job.channel, !job.fromPip);
    if (!dest || dest.key !== job.from.key || hasActiveFocusFlights()) return;
    if (!job.fromPip && streamFrame(job.channel, false)) return;
    if (job.fromPip && !voicePath(path, job.channel)) return;
    const frames = keyframes(job.from.box, dest.box, 0, true);
    if (!frames || sameBox(job.from.box, dest.box)) { endTrip(); return; }
    endTrip();
    stopTravel();
    if (view) { closeFlight(view); view.handoff = view.snapshot = undefined; }
    try {
        // Transform only the destination wrapper. Never snapshot, replace, fade, filter, or restart the video.
        const animation = dest.element.animate(frames, { duration: getMotionDuration(340), easing: "cubic-bezier(.27,.18,.2,1)" });
        const current = travel = { animation, node: dest.element, channel: job.channel, path, pip: !job.fromPip, origin: job.from, destination: dest.box };
        if (typeof document.timeline.currentTime === "number") animation.startTime = document.timeline.currentTime;
        const release = () => {
            if (travel !== current) return;
            travel = undefined;
            rememberMedia();
            if (view) update(view, true);
        };
        void animation.finished.then(release, release);
    } catch { }
}

function armTrip(pip?: HTMLElement, route?: { from: Origin; fromPip: boolean; to: string; }) {
    const channel = SelectedChannelStore?.getVoiceChannelId();
    if (!channel || reduced() || document.hidden || document.body.classList.contains("in-popout")) return;
    const from = route?.from ?? streamFrame(channel, !!pip, pip);
    if (!from) return;
    // Capture the current *visible* rectangle before cancel when a flight is reversed midway.
    endTrip();
    const app = document.getElementById("app-mount");
    if (!app) return;
    const current: Trip = { from, channel, fromPip: route?.fromPip ?? !!pip, destination: route?.to, timer: window.setTimeout(endTrip, 680),
        monitor: new MutationObserver(() => settleTrip(current)) };
    ticket = current;
    current.monitor.observe(app, { subtree: true, childList: true, attributes: true,
        attributeFilter: ["class", "data-glide-tile", "aria-hidden", "hidden"] });
    const check = () => { if (ticket === current) { settleTrip(current); if (ticket === current) current.frame = requestAnimationFrame(check); } };
    current.frame = requestAnimationFrame(check);
}

function routeIntent(fromPath: string, to: string) {
    if (!osMotion || reduced() || fromPath === to || !fromPath || document.hidden) return;
    const id = SelectedChannelStore?.getVoiceChannelId();
    if (!id) return;
    const fromPip = !voicePath(fromPath, id), toCall = voicePath(to, id);
    if (fromPip !== toCall) { if (ticket?.destination && ticket.destination !== to) endTrip(); return; }
    if (ticket?.channel === id && ticket.fromPip === fromPip && (!ticket.destination || ticket.destination === to)) {
        ticket.destination = to; return;
    }
    const from = previousFrame(fromPath, id, fromPip);
    if (from) armTrip(undefined, { from, fromPip, to });
    else if (ticket?.destination && ticket.destination !== to) endTrip();
}

function onNavigate(event: Event) {
    const url = (event as Event & { destination?: { url?: string; }; }).destination?.url;
    if (!url) return;
    const dest = new URL(url, location.href);
    if (dest.origin === location.origin) routeIntent(pathKey(), pathKey(dest.pathname));
}

function onCommit() {
    if (!osMotion) return;
    const next = pathKey();
    if (next !== lastRoute) {
        routeIntent(lastRoute, next);
        lastRoute = next;
        refreshMemo();
    }
}

function onNativeRoute() {
    if (isLocalShareStarting()) return;
    onCommit();
    if (!osMotion || routeFrame !== undefined) return;
    routeFrame = requestAnimationFrame(() => { routeFrame = undefined; onCommit(); rememberMedia(); });
}

let observedVoice: string | null | undefined;
let observedText: string | null | undefined;
function onStore() {
    const voice = SelectedChannelStore?.getVoiceChannelId(), text = SelectedChannelStore?.getChannelId?.();
    if (voice === observedVoice && text === observedText && pathKey() === lastRoute
        && (view ? view.wrapper.isConnected && view.call.isConnected : !voice || !voicePath(lastRoute, voice) || !!memo?.frame.element.isConnected)) return;
    observedVoice = voice; observedText = text;
    scheduleRebind(); onNativeRoute();
}

function onSideDown(event: MouseEvent) {
    if (event.button === 3 || event.button === 4) rememberMedia();
}

function onInput(event: MouseEvent | KeyboardEvent) {
    if (reduced() || !(event.target instanceof Element)) return;
    if ("key" in event && event.key !== "Enter" && event.key !== " " && event.key !== "Escape") return;
    // Some Windows drivers expose XBUTTONs, others deliver only a native history traversal. This hint captures
    // geometry, never intercepts input, dispatches routing, or starts an animation on its own.
    if ("button" in event && (event.button === 3 || event.button === 4)) {
        if (event.type === "pointerdown") rememberMedia();
        return;
    }
    const pip = event.target.closest<HTMLElement>(pipVideo);
    if (pip && (event.type === "dblclick" || event.type === "click" && event.target.closest(".headerTitle_qOjco6"))) { armTrip(pip); return; }
    const wrapper = event.target.closest<HTMLElement>(wrapperSelector);
    if (wrapper && (view?.wrapper !== wrapper || !view.call.isConnected)) bind(wrapper);
    const current = view;
    if (!current) return;
    if (event.type === "dblclick" && current.call.contains(event.target) && event.target.closest(streamSelector)) {
        const captured = frame(current);
        if (captured) current.snapshot = { at: performance.now(), frame: captured };
    }
    const nativeControl = event.target.closest(fullscreenControl);
    const escape = "key" in event && event.key === "Escape" && current.fullscreen;
    if (escape || nativeControl && current.call.contains(nativeControl) && nativeControl.querySelector(fullscreenIcon)) rememberIntent(current, true);
}

function onGeometry() {
    if (view) update(view, true);
    else scheduleRebind();
}

function onVisibility() {
    if (document.hidden) { endTrip(); stopTravel(); disconnect(); forgetMemo(); }
    else { lastRoute = pathKey(); scheduleRebind(); refreshMemo(); }
}

let lastReduced = false;
function onMotionPreference() {
    const next = !!reduced();
    if (next === lastReduced) return;
    lastReduced = next;
    if (next) { endTrip(); stopTravel(); disconnect(); forgetMemo(); }
    else { scheduleRebind(); refreshMemo(); }
}

export function startFullscreenMotion() {
    if (osMotion) return;
    osMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    releaseShare = listenForLocalShareStart(onMotionPreference);
    lastReduced = !!reduced();
    osMotion.addEventListener("change", onMotionPreference);
    AccessibilityStore?.addChangeListener(onMotionPreference);
    lastRoute = pathKey();
    observedVoice = SelectedChannelStore?.getVoiceChannelId();
    observedText = SelectedChannelStore?.getChannelId?.();
    SelectedChannelStore?.addChangeListener(onStore);
    FluxDispatcher?.subscribe("ROUTE_CHANGED", onNativeRoute);
    navigatorEvents = (window as unknown as { navigation?: EventTarget; }).navigation;
    navigatorEvents?.addEventListener("navigate", onNavigate);
    navigatorEvents?.addEventListener("currententrychange", onNativeRoute);
    window.addEventListener("popstate", onNativeRoute);
    document.addEventListener("mousedown", onSideDown, true);
    document.addEventListener("dblclick", onInput, true);
    document.addEventListener("pointerdown", onInput, true);
    document.addEventListener("click", onInput, true);
    document.addEventListener("keydown", onInput, true);
    document.addEventListener("fullscreenchange", onGeometry);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("resize", onGeometry);
    if (!reduced()) { scheduleRebind(); rememberMedia(); refreshMemo(); }
}

export function stopFullscreenMotion() {
    releaseShare?.(); releaseShare = undefined;
    osMotion?.removeEventListener("change", onMotionPreference);
    osMotion = undefined;
    AccessibilityStore?.removeChangeListener(onMotionPreference);
    SelectedChannelStore?.removeChangeListener(onStore);
    FluxDispatcher?.unsubscribe("ROUTE_CHANGED", onNativeRoute);
    navigatorEvents?.removeEventListener("navigate", onNavigate);
    navigatorEvents?.removeEventListener("currententrychange", onNativeRoute);
    window.removeEventListener("popstate", onNativeRoute);
    document.removeEventListener("mousedown", onSideDown, true);
    if (routeFrame !== undefined) cancelAnimationFrame(routeFrame);
    if (lateMemo !== undefined) clearTimeout(lateMemo);
    routeFrame = lateMemo = undefined;
    lastRoute = "";
    observedVoice = observedText = undefined;
    forgetMemo();
    navigatorEvents = undefined;
    endTrip();
    stopTravel();
    document.removeEventListener("dblclick", onInput, true);
    document.removeEventListener("pointerdown", onInput, true);
    document.removeEventListener("click", onInput, true);
    document.removeEventListener("keydown", onInput, true);
    document.removeEventListener("fullscreenchange", onGeometry);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("resize", onGeometry);
    if (rebindFrame !== undefined) window.cancelAnimationFrame(rebindFrame);
    rebindFrame = undefined;
    disconnect();
}
