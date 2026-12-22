import { AccessibilityStore, SelectedChannelStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

// The toolbar's selected class is shared by many unrelated actions. Geometry
// is captured on input, but only a real DM-profile visibility edge can play.
const panelSelector = ".user-profile-sidebar.user-profile-sidebar-redesign, .outer_P1YEjQ.user-profile-sidebar";
const toolbarControl = ".iconWrapper_ybUK7Z.clickable_ybUK7Z";
const callSurface = ":is([class^='callContainer_'],[class*=' callContainer_'])";
const panelBaseMs = 235;
const ease = "cubic-bezier(.22,.74,.19,1)";

type Box = { x: number; y: number; w: number; h: number; };
type Pane = { node: HTMLElement; box: Box; right: boolean; background: string; };
type State = { route: string; main?: HTMLElement; chat?: Box; pane?: Pane; };
type Flight = {
    route: string; main?: HTMLElement; initialChat?: Box; layoutTo?: Box;
    fullMs: number; minLayoutMs: number; anims: Animation[]; lead: Animation; layout?: Animation; extent: number;
    from: number; to: number; opening: boolean; pane: Pane;
    ghost?: HTMLElement; ro?: ResizeObserver; frame?: number; timer?: number;
};

let app: HTMLElement | null = null;
let stage: State | undefined;
let input: (State & { time: number; }) | undefined;
let flying: Flight | undefined;
let tree: MutationObserver | undefined;
let panelWatch: MutationObserver | undefined;
let os: MediaQueryList | undefined;
let watched: HTMLElement | undefined;
let pendingFrame: number | undefined;
let settledSize: ResizeObserver | undefined;
let active = false;
let routeQuietUntil = 0;
let nav: EventTarget | undefined;
let sampling = false;

function route() {
    return /^\/channels\/@me\/\d+\/?$/.test(location.pathname) ? location.pathname : "";
}

function reduced() {
    return os?.matches || AccessibilityStore?.useReducedMotion === true;
}

function box(node: HTMLElement): Box | undefined {
    const { x, y, width: w, height: h } = node.getBoundingClientRect();
    if (w >= 2 && h >= 2) return { x, y, w, h };
}

function mainPane() {
    if (!app) return;
    const items = new Set<HTMLElement>();
    for (const list of app.querySelectorAll("[data-list-id='chat-messages'], ol[id^='chat-messages']")) {
        const node = list.closest<HTMLElement>("main, [role='main'], [class^='chatContent_'], [class*=' chatContent_']");
        if (node) items.add(node);
    }
    if (!items.size) for (const node of app.querySelectorAll<HTMLElement>("main[class*='chatContent_'], [role='main'][class*='chatContent_']")) items.add(node);
    const shown = [...items].filter(node => node.getClientRects().length && !node.closest(callSurface + ", [role='dialog'], [data-popout-root]"));
    return shown.length === 1 ? shown[0] : undefined;
}

function read(): State {
    const r = route();
    if (!r || !app) return { route: r };
    const main = stage?.route === r && stage.main?.isConnected && stage.main.getClientRects().length ? stage.main : mainPane();
    const chat = main && box(main);
    let pane: Pane | undefined;
    for (const node of app.querySelectorAll<HTMLElement>(panelSelector)) {
        const rect = box(node);
        if (!rect || node.closest(callSurface + ", [role='dialog'], [aria-hidden='true'], [data-popout-root]")) continue;
        const css = getComputedStyle(node);
        if (css.visibility === "hidden" || css.display === "none") continue;
        if (pane) return { route: r, main, chat }; // overlapping profiles/popouts: no guessing
        const right = chat ? rect.x + rect.w / 2 >= chat.x + chat.w / 2 : rect.x + rect.w / 2 >= window.innerWidth / 2;
        pane = { node, box: rect, right, background: css.backgroundColor };
    }
    return { route: r, main, chat, pane };
}

function cleanup(f: Flight) {
    if (flying !== f) return;
    flying = undefined;
    f.ro?.disconnect();
    if (f.frame !== undefined) cancelAnimationFrame(f.frame);
    if (f.timer !== undefined) clearTimeout(f.timer);
    for (const a of f.anims) a.cancel();
    f.ghost?.remove();
}

function remember() {
    if (!active || flying) return;
    stage = read();
    bindSize();
}

function finish(f: Flight) {
    if (flying !== f) return;
    cleanup(f);
    remember();
}

function progress(a: Animation | undefined) {
    if (!a) return 0;
    return a.effect?.getComputedTiming().progress ?? (a.playState === "finished" ? 1 : 0);
}

function projectedChat(f: Flight) {
    const a = f.initialChat, b = f.layoutTo;
    if (!a || !b || !f.layout) return a;
    const p = progress(f.layout);
    return { x: a.x + (b.x - a.x) * p, y: a.y + (b.y - a.y) * p, w: a.w + (b.w - a.w) * p, h: a.h + (b.h - a.h) * p };
}

function amount(f: Flight) {
    return f.from + (f.to - f.from) * progress(f.lead);
}

function animate(node: HTMLElement, keys: Keyframe[], ms: number) {
    try {
        const a = node.animate(keys, { duration: ms, easing: ease, fill: "backwards" });
        void a.finished.catch(() => {});
        return a;
    } catch { }
}

function surface(pane: Pane) {
    const b = pane.box;
    const ghost = document.createElement("div");
    ghost.className = "vc-glide-dm-profile-surface";
    ghost.inert = true;
    ghost.setAttribute("aria-hidden", "true");
    const color = pane.background;
    Object.assign(ghost.style, {
        position: "fixed", zIndex: "2", boxSizing: "border-box", pointerEvents: "none", overflow: "hidden",
        left: b.x + "px", top: b.y + "px", width: b.w + "px", height: b.h + "px",
        backgroundColor: color && color !== "rgba(0, 0, 0, 0)" && color !== "transparent"
            ? color : "var(--background-surface-high, var(--background-secondary, #232428))",
        [pane.right ? "borderLeft" : "borderRight"]: "1px solid var(--border-subtle, rgba(128,128,128,.14))"
    });
    // No clone, image, message, name or profile content survives native unmount.
    app!.append(ghost);
    return ghost;
}

function panelFrames(pane: Pane, from: number, to: number, ghost: boolean): Keyframe[] {
    const side = pane.right ? 1 : -1;
    return [from, to].map(n => {
        const d = Math.max(0, pane.box.w - n);
        return {
            translate: `${d * side}px 0px`,
            clipPath: pane.right ? `inset(0 ${d}px 0 0)` : `inset(0 0 0 ${d}px)`,
            opacity: ghost ? .72 * n / pane.box.w : .65 + .35 * n / pane.box.w
        };
    });
}

// Pick only the flex item containing the DM chat. Never transform #app-mount,
// the entire channel view, another sidebar, or an active call.
function flexItem(main: HTMLElement, pane: Pane): HTMLElement | undefined {
    for (let item: HTMLElement | null = main; item && item !== app; item = item.parentElement) {
        const row = item.parentElement;
        if (!row || row === app || item.contains(pane.node)) break;
        const css = getComputedStyle(row);
        if (!css.display.includes("flex") || !css.flexDirection.startsWith("row")) continue;
        const b = box(item), r = box(row);
        if (!b || !r || r.h < b.h * .6 || b.w < 150) continue;
        // A nested message-list flex row cannot be the panel's docking row.
        // On unmount the right/left edge still identifies the row, including a
        // portal where the visible panel and native layout spacer are separate.
        const edge = pane.right ? r.x + r.w : r.x;
        const panelEdge = pane.right ? pane.box.x + pane.box.w : pane.box.x;
        if (Math.abs(edge - panelEdge) <= 24) return item;
    }
}

function fit(f: Flight) {
    if (flying !== f || f.layout || !f.main || !f.initialChat || !f.main.isConnected || route() !== f.route) return;
    const actual = box(f.main);
    if (!actual) return;
    const before = f.initialChat;
    const dw = before.w - actual.w, dx = before.x - actual.x;
    if (Math.abs(dw) < 1 && Math.abs(dx) < 1) return; // split commits: keep waiting for real layout
    if (Math.abs(dw) > f.extent + 48 || Math.abs(dx) > f.extent + 48 || Math.abs(actual.y - before.y) > 24) return;
    const elapsed = progress(f.lead);
    const ms = Math.max(f.minLayoutMs, Math.round(f.fullMs * (1 - elapsed)));
    let effect: Animation | undefined;
    if (Math.abs(dw) >= 1) {
        const item = flexItem(f.main, f.pane);
        if (!item) return;
        const key = f.pane.right ? "marginRight" : "marginLeft";
        const base = parseFloat(getComputedStyle(item)[key]);
        if (!Number.isFinite(base)) return;
        effect = animate(item, [{ [key]: (base - dw) + "px" }, { [key]: base + "px" }], ms);
        if (effect) {
            // Fixed-width/non-flex layouts may ignore the compensation. Don't
            // leave an ineffective margin on the chat or force its text to scale.
            const measured = box(f.main);
            if (!measured || Math.abs(measured.w - before.w) > Math.max(3, Math.abs(dw) * .35)) {
                effect.cancel();
                effect = undefined;
            }
        }
    } else if (Math.abs(dx) >= 1 && !f.main.querySelector("video, canvas, iframe") && !f.main.closest(callSurface)) {
        // Fixed-width centred chats can shift sideways without changing width.
        // Pure translation only: never stretch glyphs, video or avatars.
        if (getComputedStyle(f.main).translate === "none")
            effect = animate(f.main, [{ translate: `${dx}px 0px` }, { translate: "0px 0px" }], ms);
    }
    if (effect) {
        f.layout = effect;
        f.layoutTo = actual;
        f.anims.push(effect);
        f.ro?.disconnect();
    }
}

function launch(old: State, next: State, from: number, opening: boolean) {
    const pane = opening ? next.pane : old.pane;
    if (!pane || !app || old.route !== next.route || !next.route || reduced()) return;
    const { w } = pane.box;
    const start = Math.max(0, Math.min(w, from)), end = opening ? w : 0;
    if (Math.abs(start - end) < 1) return;
    const ghost = opening ? undefined : surface(pane);
    const target = ghost ?? pane.node;
    const fullMs = getMotionDuration(panelBaseMs), minLayoutMs = getMotionDuration(95);
    const ms = Math.max(getMotionDuration(100), Math.round(fullMs * Math.sqrt(Math.abs(end - start) / w)));
    const lead = animate(target, panelFrames(pane, start, end, !!ghost), ms);
    if (!lead) { ghost?.remove(); return; }
    const f: Flight = {
        route: next.route, main: next.main, initialChat: old.main === next.main ? old.chat : undefined,
        fullMs, minLayoutMs, anims: [lead], lead, extent: w, from: start, to: end, opening, pane, ghost
    };
    flying = f;
    fit(f);
    if (!f.layout && f.main && typeof ResizeObserver === "function") {
        f.ro = new ResizeObserver(() => fit(f));
        f.ro.observe(f.main);
        if (f.main.parentElement) f.ro.observe(f.main.parentElement);
    }
    f.frame = requestAnimationFrame(() => { f.frame = undefined; fit(f); });
    // Give a late native spacer enough time to finish its remaining short
    // motion. No frame polling or persistent animation in an idle chat.
    void lead.finished.then(async () => {
        if (flying !== f) return;
        const { layout } = f;
        if (layout) await layout.finished.catch(() => {});
        finish(f);
    }, () => {});
    f.timer = window.setTimeout(() => finish(f), fullMs + minLayoutMs + 115);
}

function bindSize() {
    settledSize?.disconnect();
    if (!stage?.route || !stage.main || flying || typeof ResizeObserver !== "function") return;
    settledSize ??= new ResizeObserver(() => {
        if (flying || !stage?.route || stage.route !== route()) return;
        // A pending click stores the pre-commit rect separately; never
        // overwrite the remembered presence while the panel is being removed.
        if (stage.main) stage.chat = box(stage.main);
        if (stage.pane?.node.isConnected) {
            const rect = box(stage.pane.node);
            if (rect) stage.pane.box = rect;
        }
    });
    settledSize.observe(stage.main);
    if (stage.pane?.node.isConnected) settledSize.observe(stage.pane.node);
}

function inspect() {
    if (!active) return;
    const r = route();
    if (!stage || !r || r !== stage.route) {
        if (flying) cleanup(flying);
        // A newly selected DM can hydrate its already-open sidebar in stages.
        // Do not mistake that for the user opening it in the current room.
        routeQuietUntil = performance.now() + 320;
        input = undefined;
        stage = read();
        observePane();
        bindSize();
        return;
    }
    const next = read(), old = stage;
    if (old.main && next.main && old.main !== next.main) {
        if (flying) cleanup(flying);
        input = undefined;
        stage = next; observePane(); bindSize();
        return;
    }
    if (!!old.pane === !!next.pane) {
        if (flying) fit(flying);
        else if (next.pane?.node !== old.pane?.node || old.main !== next.main) {
            stage = next; observePane(); bindSize();
        }
        return;
    }
    const opening = !!next.pane;
    const f = flying;
    const observed = input?.route === r && input.main === next.main && performance.now() - input.time < 550 ? input : undefined;
    const before: State = {
        ...old, chat: observed?.chat ?? (f ? projectedChat(f) : old.chat),
        pane: !opening ? f?.pane ?? observed?.pane ?? old.pane : old.pane
    };
    const from = f ? amount(f) : opening ? 0 : before.pane!.box.w;
    if (f) cleanup(f);
    // read() may have sampled a partly translated rect from the previous flight.
    // Once our effect is removed, capture the actual native destination again.
    const dest = read();
    stage = dest; input = undefined; settledSize?.disconnect();
    observePane();
    if ((observed || performance.now() >= routeQuietUntil) && before.main?.isConnected !== false)
        launch(before, dest, from, opening);
    if (!flying) bindSize();
}

function observePane() {
    // Native can hide the existing panel instead of unmounting it. Keep a
    // narrow attribute watcher so a programmatic unhide is observed as well.
    const node = stage?.pane?.node ?? (stage?.route && app ? app.querySelector<HTMLElement>(panelSelector) ?? undefined : undefined);
    if (node === watched) return;
    panelWatch?.disconnect(); watched = node;
    if (!node) return;
    panelWatch ??= new MutationObserver(inspect);
    for (let p: HTMLElement | null = node; p && p !== app; p = p.parentElement)
        panelWatch.observe(p, { attributes: true, attributeFilter: ["hidden", "aria-hidden", "class", "style"] });
}

function queueInspect() {
    if (pendingFrame !== undefined) return;
    pendingFrame = requestAnimationFrame(() => { pendingFrame = undefined; inspect(); });
}

function onTree(records: MutationRecord[]) {
    if (!stage || route() !== stage.route || (!!stage.route && !!stage.main && !stage.main.isConnected) || (stage.pane && !stage.pane.node.isConnected)) { onRoute(); return; }
    if (!stage.route) return;
    if (!stage.main) {
        for (const r of records) for (const n of r.addedNodes) {
            if (n instanceof Element && (n.matches("main, [role='main'], [data-list-id='chat-messages']")
                || n.querySelector("main, [role='main'], [data-list-id='chat-messages']"))) { inspect(); return; }
        }
    }
    if (flying && !flying.layout) fit(flying);
    for (const r of records) {
        if (r.target instanceof Element && r.target.closest("[data-list-id='chat-messages'], ol[id^='chat-messages'],.user-profile-sidebar")) continue;
        for (const n of r.addedNodes) {
            if (!(n instanceof Element)) continue;
            if (n.matches(panelSelector) || n.firstElementChild && n.getElementsByClassName("user-profile-sidebar").length) { inspect(); return; }
        }
    }
}

function capture(e: Event) {
    if (!route() || !(e.target instanceof Element)) return;
    if (e instanceof KeyboardEvent && e.key !== "Escape" && e.key !== "Enter" && e.key !== " ") return;
    if (!e.target.closest(toolbarControl) && !(e instanceof KeyboardEvent && e.key === "Escape") && !e.target.closest(panelSelector)) return;
    if (route() !== stage?.route) inspect();
    const s = read();
    input = { ...s, time: performance.now() };
    queueInspect();
}

function bindTree() {
    // Desktop Chromium's Navigation API covers history and Discord's SPA
    // transitions. A guild/Friends page cannot have this specific DM dock.
    // Older builds retain the route-detection observer as a fallback.
    const need = !!route() || !nav;
    if (need === sampling || !app || !tree) return;
    if (need) tree.observe(app, { subtree: true, childList: true });
    else tree.disconnect();
    sampling = need;
}

function onRoute() {
    bindTree();
    inspect();
    queueInspect();
}

function selectedChanged() {
    const next = route();
    if (next !== stage?.route) onRoute();
}

function preference() {
    if (reduced() && flying) cleanup(flying);
    remember(); observePane();
}

export function startProfileSidebarMotion() {
    if (active) return;
    app = document.getElementById("app-mount");
    if (!app) return;
    active = true;
    os = matchMedia("(prefers-reduced-motion: reduce)");
    os.addEventListener("change", preference);
    AccessibilityStore?.addChangeListener(preference);
    stage = read(); observePane(); bindSize();
    tree = new MutationObserver(onTree);
    nav = (window as Window & { navigation?: EventTarget; }).navigation;
    nav?.addEventListener("currententrychange", onRoute);
    SelectedChannelStore?.addChangeListener(selectedChanged);
    bindTree();
    document.addEventListener("pointerdown", capture, true);
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
    window.addEventListener("popstate", onRoute);
}

export function stopProfileSidebarMotion() {
    active = false;
    nav?.removeEventListener("currententrychange", onRoute); nav = undefined;
    SelectedChannelStore?.removeChangeListener(selectedChanged);
    sampling = false;
    tree?.disconnect(); panelWatch?.disconnect(); settledSize?.disconnect();
    tree = panelWatch = undefined; settledSize = undefined; watched = undefined;
    if (flying) cleanup(flying);
    if (pendingFrame !== undefined) cancelAnimationFrame(pendingFrame);
    pendingFrame = undefined;
    document.removeEventListener("pointerdown", capture, true);
    document.removeEventListener("click", capture, true);
    document.removeEventListener("keydown", capture, true);
    window.removeEventListener("popstate", onRoute);
    os?.removeEventListener("change", preference);
    AccessibilityStore?.removeChangeListener(preference);
    os = undefined; app = null; stage = input = undefined; routeQuietUntil = 0;
}
