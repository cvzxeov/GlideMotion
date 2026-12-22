import { AccessibilityStore, ChannelRTCStore, SelectedChannelStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isLocalShareStarting, listenForLocalShareStart } from "./localShareStartup";
import { isFocusMotionBusy } from "./motion";
import { motionBlurFrames } from "./motionBlur";

const wrapper = ".wrapper_hbKzX7";
const callSelector = ".callContainer_hbKzX7";
const panelSelector = ".channelChatWrapper_hbKzX7";
const chatSelector = ".chat_fjXxyy";
const layerSelector = ".chatLayerWrapper_FrbQJp";
const nativePane = `${layerSelector} > .container_FrbQJp:not(.chatTarget_FrbQJp):has(${chatSelector})`;
const chatTarget = ".chatTarget_FrbQJp.notFloating_FrbQJp";
const avatarLayer = ".background_SZIJT_ .avatarWrapper_SZIJT_";
const grid = ".videoGrid_QKgWuD";
const focus = ".focusedVideo_QKgWuD[data-glide-tile]";
const rail = ".participantsWrapperAnimated_FowdXv";
const voice = ".voiceCallWrapper_QKgWuD";
const tag = "[data-glide-tile]";
const scope = "data-glide-side-chat-flight";
const unclip = "data-glide-side-chat-unclip";
const ease = "cubic-bezier(0.18, 0.78, 0.24, 1)";
const panelBaseMs = 235;

type Parts = { root: HTMLElement; host: HTMLElement; call: HTMLElement; panel: HTMLElement; };
type Pane = { node: HTMLElement; bounds: DOMRect; color: string; side: 1 | -1; docked: boolean; reservesSpace: boolean; spacer?: HTMLElement; };
type Tile = { node: HTMLElement; bounds: DOMRect; avatar?: DOMRect; };
type Closing = { pane: Pane; since: number; duration: number; animation?: Animation; accent?: Animation; shell: boolean; };
type Snapshot = {
    parts: Parts;
    bounds: DOMRect;
    callBounds: DOMRect;
    full: boolean;
    sidebar: boolean;
    scene: string;
    pane?: Pane;
    tiles: Map<string, Tile>;
};
type Phase = {
    duration: number;
    origin: Snapshot;
    opening: boolean;
    peers: Element[];
    timer: number;
    moved: Set<string>;
    spacer?: HTMLElement;
    waitingPane: boolean;
    lateSizes?: ResizeObserver;
    latePositions?: MutationObserver;
    probe?: number;
};
type Seed = { at: number; state: Snapshot; };

let watched: Parts | undefined;
let baseline: Snapshot | undefined;
let seed: Seed | undefined;
let phase: Phase | undefined;
let prearmedSpacer: HTMLElement | undefined;
let closing: Closing | undefined;
let dom: MutationObserver | undefined;
let sizes: ResizeObserver | undefined;
let motion: MediaQueryList | undefined;
let style: HTMLStyleElement | undefined;
let bindFrame: number | undefined;
let settleFrame: number | undefined;
let marked: HTMLElement | undefined;
const unclipped = new Set<HTMLElement>();
const flights = new Map<Animation, HTMLElement | undefined>();

function reduced() {
    return isLocalShareStarting() || motion?.matches === true || AccessibilityStore?.useReducedMotion === true;
}

function parts(root: HTMLElement): Parts | undefined {
    const host = root.parentElement;
    const call = root.querySelector<HTMLElement>(`:scope > ${callSelector}`);
    const panel = root.querySelector<HTMLElement>(`:scope > ${panelSelector}`);
    if (host && call && panel && root.getClientRects().length) return { root, host, call, panel };
}

function nativeSpacer(panel: HTMLElement, width?: number) {
    const candidates = [...panel.children].filter((child): child is HTMLElement => child instanceof HTMLElement
        && !child.className && !child.childElementCount && (child.style.minWidth !== "" || child.style.width !== ""));
    if (width && Number.isFinite(width)) {
        const match = candidates.find(child => Math.abs(child.getBoundingClientRect().width - width) <= 8);
        if (match) return match;
    }
    if (candidates.length === 1) return candidates[0];
}

function chatIntended() {
    const channel = SelectedChannelStore?.getVoiceChannelId();
    return !!channel && ChannelRTCStore?.getChatOpen(channel) === true;
}

function paneFor({ root, host, panel }: Parts, bounds: DOMRect): Pane | undefined {
    // The native panel is portaled to the call's sibling layer; panel itself reserves space.
    const candidates = [...host.querySelectorAll<HTMLElement>(nativePane)].filter(node => {
        const owner = node.closest(wrapper);
        return !owner || owner === root;
    });
    if (candidates.length !== 1) return;
    const [node] = candidates;
    const rect = node.getBoundingClientRect();
    if (rect.width < 12 || rect.height < 12) return;
    const targetNode = node.parentElement?.querySelector<HTMLElement>(`:scope > ${chatTarget}`);
    const target = targetNode?.getBoundingClientRect();
    const targetWidth = target?.width || Number.parseFloat(targetNode?.style.width || "");
    const reserved = panel.getBoundingClientRect();
    const overlap = target ? Math.min(reserved.right, target.right) - Math.max(reserved.left, target.left) : 0;
    const docked = !!target && reserved.width >= rect.width - 6
        && (target.width < 2 || overlap >= Math.min(reserved.width, target.width) - 12);
    const spacer = targetNode ? nativeSpacer(panel, targetWidth) : undefined;
    const color = window.getComputedStyle(node).backgroundColor;
    return {
        node,
        bounds: rect,
        color: color === "rgba(0, 0, 0, 0)" ? window.getComputedStyle(panel).backgroundColor : color,
        side: rect.left + rect.width / 2 >= bounds.left + bounds.width / 2 ? 1 : -1,
        docked,
        reservesSpace: !!targetNode,
        spacer
    };
}

function sceneOf(call: HTMLElement) {
    const gridView = call.querySelector<HTMLElement>(grid);
    const focuses = call.querySelectorAll<HTMLElement>(focus);
    if (gridView && focuses.length === 0) return { key: "grid", lane: gridView };
    if (!gridView && focuses.length === 1) {
        const [main] = focuses;
        const rails = call.querySelectorAll<HTMLElement>(rail);
        return { key: `focus:${main.dataset.glideTile}`, lane: rails.length === 1 ? rails[0] : null, main };
    }
    if (!gridView && !focuses.length && call.querySelector(voice)) return { key: "voice", lane: null };
}

function sample(view: Parts): Snapshot | undefined {
    const { call, root } = view;
    const scene = sceneOf(call);
    if (!scene) return;
    const bounds = root.getBoundingClientRect();
    const callBounds = call.getBoundingClientRect();
    if (callBounds.width < 2 || callBounds.height < 2) return;
    const pane = paneFor(view, bounds);
    const tiles = new Map<string, Tile>();
    const duplicates = new Set<string>();
    const nodes = [...scene.lane?.querySelectorAll<HTMLElement>(tag) ?? []];
    const railBounds = scene.main && scene.lane && !unclipped.has(scene.lane) ? scene.lane.getBoundingClientRect() : undefined;
    if (scene.main) nodes.unshift(scene.main);
    for (const node of nodes) {
        const key = node.dataset.glideTile;
        if (!key || duplicates.has(key) || node !== scene.main && key === scene.main?.dataset.glideTile) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2 || rect.right <= callBounds.left || rect.left >= callBounds.right
            || rect.bottom <= callBounds.top || rect.top >= callBounds.bottom) continue;
        if (node !== scene.main && railBounds && (rect.right <= railBounds.left || rect.left >= railBounds.right
            || rect.bottom <= railBounds.top || rect.top >= railBounds.bottom)) continue;
        if (tiles.has(key)) {
            duplicates.add(key);
            tiles.delete(key);
            continue;
        }
        tiles.set(key, { node, bounds: rect, avatar: pane ? readAvatar(node, key)?.getBoundingClientRect() : undefined });
        if (tiles.size >= 24) break;
    }
    return {
        parts: view, bounds, callBounds, tiles, scene: scene.key, pane, sidebar: root.classList.contains("sidebarOpen_hbKzX7"),
        full: root.classList.contains("fullScreen_hbKzX7") || !!document.fullscreenElement
    };
}

function clearMark() {
    marked?.removeAttribute(scope);
    marked = undefined;
    for (const node of unclipped) node.removeAttribute(unclip);
    unclipped.clear();
}

function clearPhase() {
    if (!phase) return;
    window.clearTimeout(phase.timer);
    phase.lateSizes?.disconnect();
    phase.latePositions?.disconnect();
    if (phase.probe !== undefined) window.cancelAnimationFrame(phase.probe);
    phase = undefined;
    if (!flights.size) clearMark();
}

function cancelFlights() {
    closing = undefined;
    clearPhase();
    for (const [animation, ghost] of flights) {
        animation.cancel();
        ghost?.remove();
    }
    flights.clear();
    clearMark();
}

function run(node: HTMLElement, frames: Keyframe[], duration: number, ghost?: HTMLElement, elapsed = 0) {
    try {
        const animation = node.animate(frames, { duration, easing: ease, fill: "backwards" });
        if (elapsed) animation.currentTime = elapsed;
        flights.set(animation, ghost);
        const release = () => {
            if (!flights.delete(animation)) return;
            ghost?.remove();
            if (closing?.animation === animation) closing = undefined;
            if (!flights.size && !phase) {
                clearMark();
                queueSettle();
            }
        };
        void animation.finished.then(release, release);
        return animation;
    } catch { ghost?.remove(); }
}

function panelFrames(pane: Pane, opening: boolean) {
    const outside = {
        translate: `${pane.side * pane.bounds.width}px 0px`,
        clipPath: pane.side === 1 ? "inset(0 100% 0 0)" : "inset(0 0 0 100%)",
        opacity: opening ? 0.76 : 0
    };
    const inside = { translate: "0px 0px", clipPath: "inset(0)", opacity: opening ? 1 : 0.9 };
    return opening ? [outside, inside] : [inside, outside];
}

function chatGlyph(pane: Pane) {
    // The native header is the sibling BEFORE the call's message feed.
    const header = pane.node.querySelector(chatSelector)?.previousElementSibling;
    if (header?.matches("section.container_ybUK7Z"))
        return header.querySelector<HTMLElement>(".channelIcon_ybUK7Z.iconWrapper_ybUK7Z") ?? undefined;
}

function chatAccent(pane: Pane, motion: Animation | undefined, duration: number, glyph = chatGlyph(pane), elapsed = 0) {
    if (!motion || !glyph) return;
    const frames = motionBlurFrames(glyph, pane.bounds.width, .85);
    if (!frames) return;
    const accent = run(glyph, frames, duration, undefined, elapsed);
    if (accent && typeof motion.startTime === "number") accent.startTime = motion.startTime;
    return accent;
}

function shellGlyph(header: HTMLElement, pane: Pane) {
    // Only the geometry of the stock 24px ChatIcon, never a message or SVG reference.
    const art = chatGlyph(pane)?.querySelector(":scope > svg");
    const paths = art && [...art.children];
    if (!paths?.length || paths.length > 4 || paths.some(p => p.localName !== "path" || !p.getAttribute("d"))) return;
    const doc = header.ownerDocument;
    const marker = doc.createElement("span");
    Object.assign(marker.style, { position: "absolute", insetInlineStart: "16px", top: "11px",
        width: "24px", height: "24px", color: "var(--icon-muted, var(--interactive-icon-default))" });
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    for (const original of paths) {
        const path = doc.createElementNS(ns, "path");
        path.setAttribute("d", original.getAttribute("d")!);
        path.setAttribute("fill", "currentColor");
        if (original.getAttribute("fill-rule") === "evenodd") path.setAttribute("fill-rule", "evenodd");
        svg.append(path);
    }
    marker.append(svg);
    header.append(marker);
    return marker;
}

function launchCloseShell(current: Closing, next: Snapshot) {
    if (current.shell || current.pane.node.isConnected) return;
    current.shell = true;
    const outgoing = current.animation;
    const timing = outgoing?.currentTime;
    const elapsed = Math.max(0, typeof timing === "number" ? timing : performance.now() - current.since);
    if (elapsed >= current.duration - 12) {
        if (closing === current) closing = undefined;
        return;
    }
    const { pane } = current;
    const ghost = next.parts.host.ownerDocument.createElement("div");
    ghost.className = "vc-glide-side-chat-backdrop";
    ghost.inert = true;
    ghost.setAttribute("aria-hidden", "true");
    Object.assign(ghost.style, {
        position: "fixed", pointerEvents: "none", zIndex: "3", boxSizing: "border-box",
        left: `${pane.bounds.left}px`, top: `${pane.bounds.top}px`,
        width: `${pane.bounds.width}px`, height: `${pane.bounds.height}px`,
        borderInlineStart: "1px solid rgba(147, 155, 181, 0.28)",
        backgroundColor: pane.color === "rgba(0, 0, 0, 0)" ? "var(--background-base-lowest, #171821)" : pane.color
    });
    const header = ghost.ownerDocument.createElement("div");
    header.className = "vc-glide-side-chat-backdrop-header";
    Object.assign(header.style, {
        height: "46px",
        borderBottom: "1px solid rgba(147, 155, 181, 0.22)",
        backgroundColor: "rgba(147, 155, 181, 0.055)"
    });
    const glyph = shellGlyph(header, pane);
    ghost.append(header);
    next.parts.host.append(ghost);
    current.animation = run(ghost, panelFrames(pane, false), current.duration, ghost, elapsed);
    current.accent?.cancel();
    if (glyph) current.accent = chatAccent(pane, current.animation, current.duration, glyph, elapsed);
    outgoing?.cancel();
}

function movePanel(old: Snapshot, next: Snapshot, duration: number) {
    if (next.pane) {
        const panel = run(next.pane.node, panelFrames(next.pane, true), duration);
        chatAccent(next.pane, panel, duration);
    } else if (old.pane) {
        const current: Closing = { pane: old.pane, duration, since: performance.now(), shell: false };
        closing = current;
        if (old.pane.node.isConnected) {
            current.animation = run(old.pane.node, panelFrames(old.pane, false), duration);
            current.accent = chatAccent(old.pane, current.animation, duration);
        } else launchCloseShell(current, next);
    }
}

function stream(key: string) {
    return /^\[(?:0|1|"stream"|"hidden_stream"),/i.test(key);
}

function readAvatar(node: HTMLElement, key: string): HTMLElement | undefined {
    if (!/^\[(?:2|"user"),/i.test(key)) return;
    const matches = node.querySelectorAll<HTMLElement>(avatarLayer);
    if (matches.length === 1) return matches[0];
}

function avatarCounter(tile: Tile, before: Tile, key: string, sx: number, sy: number) {
    const node = readAvatar(tile.node, key);
    const bounds = node?.getBoundingClientRect();
    if (!node || !bounds || bounds.width < 2 || bounds.height < 2) return;
    const width = (before.avatar?.width || bounds.width) / bounds.width;
    const height = (before.avatar?.height || bounds.height) / bounds.height;
    const offsets = new Set([0, 1]);
    for (const scale of [sx, sy]) {
        const log = Math.log(scale);
        const steps = Math.ceil(Math.abs(log) / Math.log(1.15));
        for (let i = 1; i < steps; i++) offsets.add(1 - Math.expm1(log * (1 - i / steps)) / (scale - 1));
    }
    const frames = [...offsets].sort((a, b) => a - b).map(offset => {
        const lerp = (n: number) => n + (1 - n) * offset;
        return { offset, transformOrigin: "center", scale: `${lerp(width) / lerp(sx)} ${lerp(height) / lerp(sy)}` };
    });
    return { node, frames };
}

function panelPeers(state: Snapshot, outgoingSpacer?: HTMLElement) {
    return [...state.parts.panel.children].filter(child => child !== state.pane?.node
        && child !== state.pane?.spacer && child !== outgoingSpacer);
}

function geometryBusy(node: HTMLElement) {
    return node.getAnimations().some(animation => {
        if (flights.has(animation)) return true;
        const { effect } = animation;
        return effect instanceof KeyframeEffect && effect.getKeyframes().some(frame =>
            frame.transform || frame.translate || frame.scale || frame.rotate);
    });
}

function moveTiles(now: Snapshot, current: Phase) {
    const peers = panelPeers(now, current.spacer);
    if (peers.length !== current.peers.length || peers.some((node, i) => node !== current.peers[i])) {
        clearPhase();
        return;
    }
    const old = current.origin;
    const plans: { key: string; node: HTMLElement; first: Keyframe; last: Keyframe; avatar?: ReturnType<typeof avatarCounter>; }[] = [];
    for (const [key, tile] of now.tiles) {
        const { node, bounds: to } = tile;
        const prior = old.tiles.get(key);
        if (!prior || current.moved.has(key) || geometryBusy(node)) continue;
        const from = prior.bounds;
        if (stream(key) || !current.opening) {
            const x = from.x - to.x, y = from.y - to.y;
            const sx = from.width / to.width, sy = from.height / to.height;
            if (Math.min(sx, sy) < 0.25 || Math.max(sx, sy) > 4) continue;
            if (Math.abs(x) < 1 && Math.abs(y) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) continue;
            plans.push({ key, node,
                first: { transformOrigin: "0 0", translate: `${x}px ${y}px`, scale: `${sx} ${sy}` },
                last: { transformOrigin: "0 0", translate: "0px 0px", scale: "1 1" },
                avatar: current.opening ? undefined : avatarCounter(tile, prior, key, sx, sy)
            });
        } else {
            const x = from.x + from.width / 2 - (to.x + to.width / 2);
            const y = from.y + from.height / 2 - (to.y + to.height / 2);
            if (Math.abs(x) < 1 && Math.abs(y) < 1) continue;
            plans.push({ key, node, first: { translate: `${x}px ${y}px` }, last: { translate: "0px 0px" } });
        }
    }
    if (!plans.length) return;
    const clips = new Map<HTMLElement, DOMRect | null>();
    const expose = new Set<HTMLElement>();
    for (const { key, node } of plans) {
        const strip = node.closest<HTMLElement>(rail);
        const from = old.tiles.get(key)?.bounds;
        if (!strip || !from) continue;
        for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
            if (!clips.has(ancestor)) {
                const { overflowX, overflowY } = window.getComputedStyle(ancestor);
                clips.set(ancestor, [overflowX, overflowY].some(value => value === "hidden" || value === "clip" || value === "auto")
                    ? ancestor.getBoundingClientRect() : null);
            }
            const bounds = clips.get(ancestor);
            if (bounds && (from.left < bounds.left - 1 || from.right > bounds.right + 1
                || from.top < bounds.top - 1 || from.bottom > bounds.bottom + 1)) expose.add(ancestor);
            if (ancestor === strip) break;
        }
    }
    for (const node of expose) {
        node.setAttribute(unclip, "");
        unclipped.add(node);
    }
    for (const { key, node, first, last, avatar } of plans) {
        const move = run(node, [first, last], current.duration);
        if (move) current.moved.add(key);
        const counter = move && avatar && run(avatar.node, avatar.frames, current.duration);
        const tick = document.timeline.currentTime;
        if (move && counter && typeof tick === "number") move.startTime = counter.startTime = tick;
    }
    if (!current.waitingPane && [...now.tiles.keys()].every(key => !old.tiles.has(key) || current.moved.has(key))) clearPhase();
}

function watchGeometry(current: Phase, state: Snapshot) {
    if (state.tiles.size && typeof ResizeObserver === "function") {
        current.lateSizes = new ResizeObserver(() => {
            if (phase === current) settle();
        });
        for (const { node } of state.tiles.values()) current.lateSizes.observe(node);
    }
    if (state.scene.startsWith("focus:")) {
        // The centered Focus frame and its rail can translate without any size change.
        const ancestors = new Set<HTMLElement>();
        for (const { node } of state.tiles.values()) {
            for (let cursor: HTMLElement | null = node; cursor && cursor !== state.parts.call; cursor = cursor.parentElement) {
                if (ancestors.has(cursor)) break;
                ancestors.add(cursor);
            }
        }
        ancestors.add(state.parts.call);
        current.latePositions = new MutationObserver(() => {
            if (phase === current) settle();
        });
        for (const node of ancestors) current.latePositions.observe(node, { attributes: true, attributeFilter: ["style", "class"] });
        let remaining = 5;
        const probe = () => {
            current.probe = undefined;
            if (phase !== current) return;
            settle();
            if (phase === current && --remaining > 0) current.probe = window.requestAnimationFrame(probe);
        };
        current.probe = window.requestAnimationFrame(probe);
    } else queueSettle();
}

function beginPhase(origin: Snapshot, next: Snapshot, opening: boolean, waitingPane = false, spacer = next.pane?.spacer ?? origin.pane?.spacer) {
    marked = next.parts.root;
    marked.setAttribute(scope, "");
    const current: Phase = {
        duration: getMotionDuration(panelBaseMs),
        origin, opening, spacer, waitingPane, peers: panelPeers(next, spacer), moved: new Set(),
        timer: window.setTimeout(() => {
            if (phase === current) clearPhase();
            if (!flights.size) queueSettle();
        }, opening ? 190 : 260)
    };
    phase = current;
    if (!waitingPane) movePanel(origin, next, current.duration);
    if (!waitingPane && !(next.pane ?? origin.pane)?.reservesSpace) clearPhase();
    else moveTiles(next, current);
    if (phase === current) watchGeometry(current, next);
}

function rebase() {
    const view = watched && parts(watched.root);
    if (!view) return;
    baseline = sample(view);
}

function settle() {
    if (!watched?.root.isConnected) {
        detachView();
        return;
    }
    let next = sample(watched);
    if (!next || reduced() || isFocusMotionBusy() || baseline && (baseline.full !== next.full || baseline.scene !== next.scene)) {
        cancelFlights();
        baseline = next;
        seed = undefined;
        return;
    }
    const before = baseline;
    if (!before) {
        baseline = next;
        return;
    }
    if (closing) {
        if (!next.pane) launchCloseShell(closing, next);
        else if (next.pane.node === closing.pane.node && (!next.pane.docked || !next.sidebar)) {
            next = { ...next, pane: undefined };
        }
    }
    if (!chatIntended() && !next.pane) prearmedSpacer = undefined;
    if (phase?.waitingPane) {
        const current = phase;
        if (next.pane) {
            baseline = next;
            current.waitingPane = false;
            current.peers = panelPeers(next, current.spacer);
            movePanel(current.origin, next, current.duration);
            if (next.pane.reservesSpace) moveTiles(next, current);
            else clearPhase();
        } else if (chatIntended() && current.spacer?.isConnected) moveTiles(next, current);
        else {
            cancelFlights();
            baseline = next;
        }
        return;
    }
    const retainedClose = before.pane && next.pane?.node === before.pane.node && (
        before.sidebar && !next.sidebar
        || before.pane.reservesSpace && next.pane.reservesSpace && !next.pane.docked
            && !!before.pane.spacer && !before.pane.spacer.isConnected
    );
    if (retainedClose) next = { ...next, pane: undefined };
    if (!!before.pane !== !!next.pane) {
        const origin = seed && performance.now() - seed.at < 370 && seed.state.scene === before.scene
            && seed.state.full === before.full && !!seed.state.pane === !!before.pane ? seed.state : before;
        seed = undefined;
        cancelFlights();
        next = sample(watched);
        if (!next) return;
        if (retainedClose) next = { ...next, pane: undefined };
        baseline = next;
        beginPhase(origin, next, !!next.pane);
    } else if (!before.pane && !next.pane && !phase && next.sidebar && chatIntended()) {
        // A real docked voice chat can reserve the column before its visual portal appears.
        const spacer = nativeSpacer(next.parts.panel);
        if (!spacer || spacer === prearmedSpacer || spacer.getBoundingClientRect().width < 2) return;
        prearmedSpacer = spacer;
        const origin = seed && performance.now() - seed.at < 370 && !seed.state.pane
            && seed.state.scene === before.scene && seed.state.full === before.full ? seed.state : before;
        seed = undefined;
        beginPhase(origin, next, true, true, spacer);
    } else if (phase && phase.opening === !!next.pane) {
        moveTiles(next, phase);
    } else if (!flights.size) {
        baseline = next;
    }
}

function queueSettle() {
    if (settleFrame !== undefined) return;
    settleFrame = window.requestAnimationFrame(() => {
        settleFrame = undefined;
        settle();
    });
}

function changedNodes(record: MutationRecord, selector: string) {
    return [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element
        && (node.matches(selector) || !!node.querySelector(selector)));
}

function paneMutation(record: MutationRecord, view: Parts) {
    if (record.target === view.root && record.type === "attributes" || record.target === view.panel) return true;
    if (record.type !== "childList" || record.target instanceof Element && record.target.closest(chatSelector)) return false;
    return changedNodes(record, `${nativePane},${chatSelector}`);
}

function detachView() {
    dom?.disconnect();
    sizes?.disconnect();
    watched = baseline = seed = undefined;
    prearmedSpacer = undefined;
    cancelFlights();
    if (settleFrame !== undefined) window.cancelAnimationFrame(settleFrame);
    settleFrame = undefined;
}

function attachView(view: Parts) {
    if (watched?.root === view.root && watched.host === view.host && watched.call === view.call && watched.panel === view.panel) return;
    detachView();
    watched = view;
    rebase();
    dom ??= new MutationObserver(records => {
        if (!watched) return;
        // Portal mount/removal is delivered before paint. Do not wait an extra frame to slide it.
        if (records.some(record => paneMutation(record, watched!))) settle();
        else if (records.some(record => watched?.call.contains(record.target)
            && (record.type === "attributes" || changedNodes(record, `${grid},${focus},${tag}`)))) queueSettle();
    });
    dom.observe(view.host, { subtree: true, childList: true });
    dom.observe(view.root, { attributes: true, attributeFilter: ["class"] });
    dom.observe(view.call, { subtree: true, attributes: true, attributeFilter: ["data-glide-tile"] });
    if (typeof ResizeObserver === "function") {
        sizes ??= new ResizeObserver(queueSettle);
        sizes.observe(view.root);
        sizes.observe(view.call);
        sizes.observe(view.panel);
    }
}

function bindVisible() {
    if (reduced()) return;
    const app = document.getElementById("app-mount");
    const views = [...app?.querySelectorAll<HTMLElement>(wrapper) ?? []].flatMap(root => {
        const view = parts(root);
        return view && !root.classList.contains("popout_hbKzX7") ? [view] : [];
    });
    if (views.length === 1) attachView(views[0]);
    else if (!watched?.root.isConnected) detachView();
}

function queueBinding() {
    if (reduced() || bindFrame !== undefined) return;
    bindFrame = window.requestAnimationFrame(() => {
        bindFrame = undefined;
        bindVisible();
    });
}

let observedVoice: string | null | undefined;
let observedText: string | null | undefined;
let observedPath = "";
function onSelected() {
    const voice = SelectedChannelStore?.getVoiceChannelId(), text = SelectedChannelStore?.getChannelId?.(), path = location.pathname;
    if (voice === observedVoice && text === observedText && path === observedPath
        && (watched ? watched.root.isConnected && watched.call.isConnected : !voice || !path.endsWith("/" + voice))) return;
    observedVoice = voice; observedText = text; observedPath = path;
    queueBinding();
}

function onInput(event: MouseEvent | KeyboardEvent) {
    if (reduced() || event.defaultPrevented || !(event.target instanceof Element)) return;
    if ("button" in event ? event.button !== 0 : event.repeat || !["Enter", " ", "Escape"].includes(event.key)) return;
    if (isFocusMotionBusy()) {
        seed = undefined;
        cancelFlights();
        return;
    }
    const layer = event.target.closest(layerSelector);
    if (layer && !watched?.root.isConnected) bindVisible();
    const portaledChat = watched && layer && watched.host.contains(layer) && layer.querySelector(chatSelector);
    const root = event.target.closest<HTMLElement>(wrapper) ?? (portaledChat ? watched?.root : undefined);
    if (!root || root.classList.contains("popout_hbKzX7")) return;
    const view = watched?.root === root && watched.call.isConnected && watched.panel.isConnected ? watched : parts(root);
    if (!view) { if (watched?.root === root) queueBinding(); return; }
    attachView(view);
    if (event.target.closest(tag)) return;
    if (!event.target.closest("button,[role=button]") && !("key" in event && event.key === "Escape")) return;
    if (event.target.closest(chatSelector)) return;
    // The dock is toggled by native call/header chrome or a portaled header. An unrelated button should
    // not remeasure every participant. The committed model/observer still handles alternate native routes.
    if (baseline && !phase && !flights.size && !("key" in event && event.key === "Escape")
        && !event.target.closest(".headerWrapper_hbKzX7, .topControls_rTsZa_, section.container_ybUK7Z, " + layerSelector)) return;
    const state = sample(view);
    if (state) seed = { at: performance.now(), state };
}

function onSizeOrFullscreen() {
    seed = undefined;
    cancelFlights();
    rebase();
    queueBinding();
}

let releaseShare: (() => void) | undefined;
let lastReduced = false;
function onPreference() {
    const next = !!reduced();
    if (next === lastReduced) return;
    lastReduced = next;
    if (next) detachView();
    else queueBinding();
}

export function startSideChatMotion() {
    motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    releaseShare = listenForLocalShareStart(onPreference);
    lastReduced = !!reduced();
    style = document.createElement("style");
    style.textContent = `
        ${wrapper}[${scope}] { overflow: clip !important; }
        ${wrapper}[${scope}] > ${callSelector} { overflow: visible !important; }
        ${wrapper}[${scope}] [${unclip}] { overflow: visible !important; }
    `;
    document.head.append(style);
    AccessibilityStore?.addChangeListener(onPreference);
    observedVoice = SelectedChannelStore?.getVoiceChannelId();
    observedText = SelectedChannelStore?.getChannelId?.(); observedPath = location.pathname;
    SelectedChannelStore?.addChangeListener(onSelected);
    motion.addEventListener("change", onPreference);
    document.addEventListener("click", onInput, true);
    document.addEventListener("keydown", onInput, true);
    document.addEventListener("fullscreenchange", onSizeOrFullscreen);
    window.addEventListener("resize", onSizeOrFullscreen);
    bindVisible();
}

export function stopSideChatMotion() {
    releaseShare?.(); releaseShare = undefined;
    AccessibilityStore?.removeChangeListener(onPreference);
    SelectedChannelStore?.removeChangeListener(onSelected);
    observedVoice = observedText = undefined; observedPath = "";
    motion?.removeEventListener("change", onPreference);
    document.removeEventListener("click", onInput, true);
    document.removeEventListener("keydown", onInput, true);
    document.removeEventListener("fullscreenchange", onSizeOrFullscreen);
    window.removeEventListener("resize", onSizeOrFullscreen);
    if (bindFrame !== undefined) window.cancelAnimationFrame(bindFrame);
    bindFrame = undefined;
    detachView();
    motion = undefined;
    style?.remove();
    style = undefined;
}
