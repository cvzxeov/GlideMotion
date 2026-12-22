import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

const layer = ".layer_VVADeK";
const portal = ".layerContainer_VVADeK";
const inbox = layer + ' > [role="dialog"] > .container_uTMZTY';
const tabs = '.header_LSviKk .tabBar_LSviKk [role="tab"]';
const scroller = ".scroller_0JZW4Z";
const pane = scroller + ',[role="tabpanel"],.container_FgrH4y';
const card = "[data-unread-channel-id]";
const cardBox = ".box_0JZW4Z";
const collapsible = ".collapsible_OGVQYy";
const closed = '[aria-hidden="true"],[data-state="closed"],[hidden]';
const settle = "cubic-bezier(.19,.75,.22,1)";

type Box = { x: number; y: number; w: number; h: number; color: string; radius: string; };
type Flight = { node: HTMLElement; animation: Animation; kind: "open" | "tabs" | "card"; fades: boolean; };
type Tab = { node: HTMLElement; index: number; };
type Session = {
    panel: HTMLElement;
    watch: MutationObserver;
    flights: Map<HTMLElement, Flight>;
    pendingCards: Set<HTMLElement>;
    pendingFolds: Map<HTMLElement, boolean>;
    changedContent: Set<HTMLElement>;
    seen: WeakSet<HTMLElement>;
    tab?: Tab;
    switchTo?: { old?: HTMLElement; direction: number; until: number; };
    content?: HTMLElement;
    list?: HTMLElement;
    frame: number;
    scrollAt: number;
    sceneDirty: boolean;
    close?: { box: Box; time: number; };
    openUntil: number;
};

let pref: MediaQueryList | undefined;
let current: Session | undefined;
let host: HTMLElement | undefined;
let hostWatcher: MutationObserver | undefined;
let bindingFrame = 0, bindingTimeout = 0;
let trace: { node: HTMLElement; animation: Animation; } | undefined;

function reduced() {
    return !!(pref?.matches || AccessibilityStore?.useReducedMotion || document.documentElement.classList.contains("reduced-motion"));
}

function visible(node: HTMLElement, clip?: DOMRect) {
    if (!node.isConnected || node.closest(closed)) return false;
    const b = node.getBoundingClientRect();
    return b.width > 2 && b.height > 2 && b.right > Math.max(0, clip?.left ?? 0)
        && b.bottom > Math.max(0, clip?.top ?? 0) && b.left < Math.min(innerWidth, clip?.right ?? innerWidth)
        && b.top < Math.min(innerHeight, clip?.bottom ?? innerHeight) && getComputedStyle(node).visibility === "visible";
}

function selectTab(panel: HTMLElement): Tab | undefined {
    const list = [...panel.querySelectorAll<HTMLElement>(tabs)];
    const index = list.findIndex(node => node.getAttribute("aria-selected") === "true");
    if (index >= 0) return { node: list[index], index };
}

function selectContent(panel: HTMLElement, tab?: Tab) {
    const control = tab?.node.getAttribute("aria-controls");
    const content = control ? document.getElementById(control) : undefined;
    if (content instanceof HTMLElement && panel.contains(content) && content.getAttribute("role") === "tabpanel" && !content.closest(closed)) return content;
    for (const candidate of panel.querySelectorAll<HTMLElement>(pane)) {
        if (!candidate.closest(closed) && !candidate.closest(".header_LSviKk," + card)) return candidate;
    }
}

function cancel(s: Session, kind?: Flight["kind"]) {
    for (const f of s.flights.values()) if (!kind || f.kind === kind) {
        s.flights.delete(f.node);
        f.animation.cancel();
    }
}

function move(s: Session, node: HTMLElement, kind: Flight["kind"], x: number, y: number, base: number, opacity = 1, delay = 0, outY = 0) {
    if (!node.isConnected || !pref || reduced() || document.hidden || !s.panel.contains(node) || typeof node.animate !== "function") return;
    const old = s.flights.get(node);
    if (!old && s.flights.size >= (isGlideEconomy() ? 4 : 7)) return;
    const cs = getComputedStyle(node);
    // Translate is additive; authored opacity is never replaced. Never add a
    // filter, change layout/scroll, or restart native media animations.
    const fade = opacity < 1 && !old?.fades && Number(cs.opacity) >= .98;
    old?.animation.cancel();
    const first: Keyframe = { translate: x + "px " + y + "px", composite: "add" };
    const last: Keyframe = { translate: "0px " + outY + "px", composite: "add" };
    // Per-property opacity is deliberately in a separate replace frame:
    // additive opacity would otherwise brighten instead of softly reveal.
    const frames: Keyframe[] = fade
        ? [{ ...first, offset: 0 }, { opacity, offset: 0 }, { ...last, offset: 1 }, { opacity: 1, offset: 1 }]
        : [first, last];
    const animation = node.animate(frames, {
        duration: getMotionDuration(base), delay: getMotionDuration(delay), easing: settle, fill: "backwards"
    });
    const f = { node, animation, kind, fades: fade };
    s.flights.set(node, f);
    const done = () => { if (s.flights.get(node) === f) s.flights.delete(node); };
    void animation.finished.then(done, done);
}

function discardTrace() {
    if (!trace) return;
    const { node, animation } = trace;
    trace = undefined;
    animation.cancel();
    node.remove();
}

function dismissTrace(box: Box) {
    if (!pref || reduced() || document.hidden || !document.body) return;
    discardTrace();
    const node = document.createElement("div");
    node.inert = true;
    node.setAttribute("aria-hidden", "true");
    node.setAttribute("data-glide-inbox-dismiss", "");
    Object.assign(node.style, {
        position: "fixed", left: box.x + "px", top: box.y + "px", width: box.w + "px", height: box.h + "px",
        borderRadius: box.radius, backgroundColor: box.color, contain: "strict", pointerEvents: "none", zIndex: "1000"
    });
    document.body.append(node);
    const animation = node.animate([{ translate: "0 0", opacity: .20 }, { translate: "0 -4px", opacity: 0 }],
        { duration: Math.min(140, getMotionDuration(96)), easing: "ease-out", fill: "both" });
    trace = { node, animation };
    const done = () => { node.remove(); if (trace?.node === node) trace = undefined; };
    void animation.finished.then(done, done);
}

function drop(s: Session, dismiss = false) {
    if (s === current) current = undefined;
    s.watch.disconnect();
    cancelAnimationFrame(s.frame);
    cancel(s);
    s.pendingCards.clear();
    s.pendingFolds.clear();
    s.changedContent.clear();
    if (dismiss && s.close && performance.now() - s.close.time < 400) dismissTrace(s.close.box);
}

function collect(s: Session, el: Element) {
    // Limit the work for the native batch loader. No walks into message text
    // or persistent copies of channel IDs; only keep visible DOM candidates.
    if (s.pendingCards.size >= 48) return;
    const add = (target: Element) => {
        if (target instanceof HTMLElement && !s.seen.has(target) && s.pendingCards.size < 48) s.pendingCards.add(target);
    };
    if (el.matches(card)) add(el);
    else if (el.matches(cardBox)) {
        const c = el.closest(card);
        if (c) add(c);
    } else for (const candidate of el.querySelectorAll(card)) {
        add(candidate);
        if (s.pendingCards.size >= 48) break;
    }
}

function flush(s: Session) {
    s.frame = 0;
    for (const f of s.flights.values()) if (!s.panel.contains(f.node)) {
        s.flights.delete(f.node);
        f.animation.cancel();
    }
    const now = performance.now();
    const topology = s.sceneDirty;
    s.sceneDirty = false;
    const t = topology ? selectTab(s.panel) : s.tab;
    const next = topology || s.switchTo && s.changedContent.size ? selectContent(s.panel, t) : s.content;
    if (t && s.tab && t.node !== s.tab.node && t.index !== s.tab.index) {
        const direction = t.index > s.tab.index ? 1 : -1;
        s.switchTo = { direction, until: now + 420, old: s.content };
        cancel(s, "tabs");
        cancel(s, "card");
        if (visible(t.node)) move(s, t.node, "tabs", 0, 3, 144);
    }
    if (t) s.tab = t;
    if (s.switchTo && s.switchTo.until < now) s.switchTo = undefined;
    if (next && s.switchTo && (next !== s.switchTo.old || s.changedContent.has(next)) && visible(next)) {
        const direction = getComputedStyle(s.panel).direction === "rtl" ? -s.switchTo.direction : s.switchTo.direction;
        move(s, next, "tabs", direction * 7, 0, 174, .85);
        s.switchTo = undefined;
    }
    s.content = next;
    if (topology || !s.list?.isConnected) s.list = next?.matches(scroller) ? next : s.panel.querySelector<HTMLElement>(scroller) ?? undefined;
    if (s.openUntil < now) s.openUntil = -Infinity;
    if (s.openUntil >= now && visible(s.panel)) {
        s.openUntil = -Infinity;
        move(s, s.panel, "open", 0, -9, 186, .81);
    }

    if (s.list && (s.pendingCards.size || s.pendingFolds.size)) {
        const clip = s.list.getBoundingClientRect();
        // Native already springs unread removal and collapsible height. Only
        // new visible cards and their actual inner collapse body get a glide.
        const busy = now - s.scrollAt < 175 || [...s.flights.values()].some(f => f.kind === "open" || f.kind === "tabs");
        const enters: HTMLElement[] = [];
        const cardBudget = document.documentElement.hasAttribute("data-glide-economy") ? 2 : 4;
        for (const c of s.pendingCards) {
            if (!s.list.contains(c)) continue;
            const body = c.querySelector<HTMLElement>(":scope > " + cardBox);
            if (!body) continue; // a loader may mount its first useful body later
            s.seen.add(c);
            if (!busy && enters.length < cardBudget && visible(body, clip)) enters.push(body);
        }
        let order = 0;
        for (const node of enters) move(s, node, "card", 0, 6, 166, .87, order++ * 9);
        let folds = 0;
        for (const [body, wasInert] of s.pendingFolds) {
            const folded = body.hasAttribute("inert");
            if (busy || folded === wasInert || !s.list.contains(body) || !body.closest(card) || !visible(body, clip)) continue;
            // Closing shares native's height/opacity; add only a tiny lift on
            // the existing inner body, without undoing inert or tabindex.
            move(s, body, "card", 0, folded ? 0 : 4, folded ? 137 : 152, 1, 0, folded ? -3 : 0);
            if (++folds >= cardBudget - 1) break;
        }
    }
    s.pendingCards.clear();
    s.pendingFolds.clear();
    s.changedContent.clear();
}

function requestFlush(s: Session) {
    if (!s.frame) s.frame = requestAnimationFrame(() => { if (current === s) flush(s); });
}

function panelChanges(s: Session, records: MutationRecord[]) {
    if (!s.panel.isConnected || s.panel.closest(closed)) { drop(s, true); return; }
    let update = false;
    for (const r of records) {
        if (!(r.target instanceof HTMLElement)) continue;
        if (r.type === "attributes") {
            if (r.attributeName === "inert" && r.target.parentElement?.matches(collapsible) && !s.pendingFolds.has(r.target)) {
                s.pendingFolds.set(r.target, r.oldValue != null);
                update = true;
            } else if (r.attributeName === "aria-selected" && r.target.matches(tabs)) {
                s.sceneDirty = update = true;
            }
            else if (r.attributeName === "data-list-id") {
                const content = r.target.closest<HTMLElement>(pane);
                if (content && (content === r.target || content === r.target.parentElement)) {
                    s.changedContent.add(content);
                    update = true;
                }
            } else if (r.target.matches(pane)) s.sceneDirty = update = true;
            continue;
        }
        const content = r.target.closest<HTMLElement>(pane);
        if (content && (content === r.target || content === r.target.parentElement)
            && [...r.addedNodes, ...r.removedNodes].some(n => n instanceof HTMLElement)) {
            s.changedContent.add(content);
            update = true;
        }
        const inList = r.target.closest(scroller);
        const inCard = inList && r.target.closest(card);
        if (!inList && s.content && !s.panel.contains(s.content)) s.sceneDirty = update = true;
        for (const node of r.addedNodes) if (node instanceof HTMLElement) {
            // Existing message content can update repeatedly. Avoid descendant
            // queries there; care only about a newly hydrated card's own box.
            if (inCard) {
                if (r.target === inCard && node.matches(cardBox)) collect(s, node);
                continue;
            }
            if (!inList && (node.matches(pane) || node.querySelector(pane))) s.sceneDirty = update = true;
            if (inList || node.matches(scroller) || !content && node.querySelector(scroller)) collect(s, node);
        }
    }
    // Native collapse/removal updates inline style every spring frame; none
    // of those style mutations (or leaf text) should schedule visual work.
    if (update || s.pendingCards.size || Number.isFinite(s.openUntil)) requestFlush(s);
}

function mount(panel: HTMLElement, animate: boolean) {
    if (current?.panel === panel || panel.closest(closed)) return;
    if (current) drop(current);
    discardTrace();
    const s: Session = {
        panel, watch: new MutationObserver(records => panelChanges(s, records)), flights: new Map(),
        pendingCards: new Set(), pendingFolds: new Map(), changedContent: new Set(), seen: new WeakSet(),
        frame: 0, scrollAt: -Infinity, sceneDirty: false, openUntil: animate && !reduced() ? performance.now() + 420 : -Infinity
    };
    current = s;
    s.tab = selectTab(panel);
    s.content = selectContent(panel, s.tab);
    s.list = s.content?.matches(scroller) ? s.content : panel.querySelector<HTMLElement>(scroller) ?? undefined;
    for (const c of panel.querySelectorAll<HTMLElement>(card + ":has(> " + cardBox + ")")) s.seen.add(c);
    s.watch.observe(panel, { subtree: true, childList: true, attributes: true, attributeOldValue: true,
        attributeFilter: ["aria-selected", "aria-hidden", "data-state", "hidden", "inert", "data-list-id"] });
    if (Number.isFinite(s.openUntil)) {
        if (visible(panel)) { s.openUntil = -Infinity; move(s, panel, "open", 0, -9, 186, .81); }
        else requestFlush(s);
    }
}

function inspect(parent: ParentNode, animate: boolean) {
    const panel = parent instanceof HTMLElement && parent.matches(inbox) ? parent : parent.querySelector<HTMLElement>(inbox);
    if (panel && !panel.closest(closed)) mount(panel, animate);
}

function hostChanges(records: MutationRecord[]) {
    if (host && !host.isConnected) { bind(true); return; }
    if (current && (!current.panel.isConnected || current.panel.closest(closed))) drop(current, true);
    for (const r of records) {
        if (!(r.target instanceof HTMLElement) || current?.panel.contains(r.target)) continue;
        if (r.type === "attributes") {
            if (r.target.matches(inbox + "," + layer + ',[role="dialog"]')) inspect(r.target, true);
        } else for (const node of r.addedNodes) if (node instanceof HTMLElement) inspect(node, true);
    }
}

function bind(animate: boolean) {
    if (!pref) return;
    if (current && !current.panel.isConnected) drop(current, true);
    // The portal is narrow. On native builds with an extra wrapper, still
    // discover the exact supplied layer and keep observing only its portal.
    const panel = document.querySelector<HTMLElement>(inbox);
    const found = document.querySelector<HTMLElement>(portal) ?? panel?.closest(layer)?.parentElement ?? undefined;
    if (found !== host) {
        hostWatcher?.disconnect();
        hostWatcher = undefined; host = found;
        if (host) {
            hostWatcher = new MutationObserver(hostChanges);
            hostWatcher.observe(host, { subtree: true, childList: true, attributes: true,
                attributeFilter: ["aria-hidden", "data-state", "hidden"] });
            if (host.parentElement) hostWatcher.observe(host.parentElement, { childList: true });
        }
    }
    if (panel && !panel.closest(closed)) mount(panel, animate);
}

function markDismiss(s: Session) {
    s.close = undefined;
    if (reduced() || !visible(s.panel)) return;
    const b = s.panel.getBoundingClientRect(), computed = getComputedStyle(s.panel), dialog = s.panel.parentElement;
    const solid = (color: string) => !!color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)";
    const color = solid(computed.backgroundColor) ? computed.backgroundColor : dialog ? getComputedStyle(dialog).backgroundColor : "";
    if (!solid(color) || b.width > 920 || b.height > 1290) return;
    s.close = { time: performance.now(), box: { x: b.left, y: b.top, w: b.width, h: b.height, radius: computed.borderRadius, color } };
}

function input(e: Event) {
    if (e instanceof KeyboardEvent && !["Escape", "Enter", " "].includes(e.key)) return;
    if (e instanceof PointerEvent && e.button !== 0) return;
    discardTrace();
    if (current && ((e instanceof KeyboardEvent && e.key === "Escape")
        || (e.target instanceof Node && !current.panel.contains(e.target)))) markDismiss(current);
    if (!host?.isConnected && !bindingFrame && !bindingTimeout) {
        bindingFrame = requestAnimationFrame(() => { bindingFrame = 0; bind(true); });
        bindingTimeout = window.setTimeout(() => { bindingTimeout = 0; bind(true); }, 275);
    }
}

function scroll(e: Event) {
    if (!current || !(e.target instanceof HTMLElement) || !current.panel.contains(e.target)) return;
    current.scrollAt = performance.now();
    cancel(current, "card");
}

function resetVisuals() {
    discardTrace();
    if (current) {
        current.openUntil = -Infinity;
        current.close = undefined;
        current.switchTo = undefined;
        current.pendingCards.clear();
        current.pendingFolds.clear();
        current.changedContent.clear();
        cancel(current);
    }
}

export function startInboxMotion() {
    if (pref) return;
    pref = matchMedia("(prefers-reduced-motion: reduce)");
    pref.addEventListener("change", resetVisuals);
    AccessibilityStore?.addChangeListener(resetVisuals);
    document.addEventListener("pointerdown", input, true);
    document.addEventListener("keydown", input, true);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", resetVisuals);
    document.addEventListener("visibilitychange", resetVisuals);
    bind(false);
}

export function stopInboxMotion() {
    if (!pref) return;
    pref.removeEventListener("change", resetVisuals);
    AccessibilityStore?.removeChangeListener(resetVisuals);
    pref = undefined;
    document.removeEventListener("pointerdown", input, true);
    document.removeEventListener("keydown", input, true);
    document.removeEventListener("scroll", scroll, true);
    window.removeEventListener("resize", resetVisuals);
    document.removeEventListener("visibilitychange", resetVisuals);
    cancelAnimationFrame(bindingFrame); clearTimeout(bindingTimeout);
    bindingFrame = bindingTimeout = 0;
    if (current) drop(current);
    hostWatcher?.disconnect();
    host = hostWatcher = undefined;
    discardTrace();
}
