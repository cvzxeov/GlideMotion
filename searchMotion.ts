import { AccessibilityStore, ChannelSectionStore, FluxDispatcher, SelectedChannelStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

// The lazy placeholder and actual guild/DM results renderer share this native dock.
const dock = ".searchResultsWrap_QHVbp3, [class^='searchResultsWrap_'], [class*=' searchResultsWrap_']";
const excluded = ".user-profile-sidebar, [role='dialog'], [data-popout-root], [class*='callContainer_'], [class*='channelChatWrapper_'], [class*='chatLayerWrapper_']";
const mainSelector = "main[class*='chatContent_'], [role='main'][class*='chatContent_']";
const ease = "cubic-bezier(.22,.74,.19,1)";

type Box = { x: number; y: number; w: number; h: number; };
type Pane = { node: HTMLElement; b: Box; right: boolean; color: string; };
type Request = {
    host: HTMLElement; route: string; main: HTMLElement; box: Box; old?: Pane; opening: boolean;
    observer: MutationObserver; raf?: number; timer?: number;
};
type Movement = { a: Animation; from: Box; to: Box; };
type Flight = {
    host: HTMLElement; route: string; main: HTMLElement; pane: Pane; opening: boolean; from: number; to: number;
    before: Box; panel: Animation; ms: number; minMs: number; ghost?: HTMLElement; layout?: Movement; size?: ResizeObserver; tree?: MutationObserver;
    frame?: number; timer?: number;
};
let pending: Request | undefined;
let flight: Flight | undefined;
let preference: MediaQueryList | undefined;

function route() {
    return /^\/channels\/(?:@me|\d+)\/\d+(?=\/|$)/.exec(location.pathname)?.[0] ?? "";
}

function reduced() {
    return preference?.matches || AccessibilityStore?.useReducedMotion === true || document.documentElement.classList.contains("reduce-motion");
}

function readBox(node: HTMLElement): Box | undefined {
    const { x, y, width: w, height: h } = node.getBoundingClientRect();
    if (w >= 2 && h >= 2) return { x, y, w, h };
}

function eligible(node: HTMLElement) {
    return !node.closest(excluded + ", [aria-hidden='true'], [hidden]") && node.isConnected && node.getClientRects().length > 0;
}

function mainPane(host: HTMLElement) {
    const candidates = new Set(host.querySelectorAll<HTMLElement>(mainSelector));
    if (!candidates.size) for (const feed of host.querySelectorAll("[data-list-id='chat-messages'], ol[id^='chat-messages']")) {
        const main = feed.closest<HTMLElement>("main,[role='main']");
        if (main) candidates.add(main);
    }
    const shown = [...candidates].filter(n => eligible(n) && !n.querySelector("[class*='callContainer_']"));
    if (shown.length === 1) return shown[0];
}

function paneAt(host: HTMLElement, main: HTMLElement, chat: Box): Pane | undefined {
    let found: Pane | undefined;
    for (const node of host.querySelectorAll<HTMLElement>(dock)) {
        if (main.contains(node) || !eligible(node)) continue;
        const b = flight?.opening && flight.pane.node === node ? flight.pane.b : readBox(node);
        if (!b || b.w > host.clientWidth + 4 || b.h < 35
            || Math.min(b.y + b.h, chat.y + chat.h) - Math.max(b.y, chat.y) < 30) continue;
        const style = getComputedStyle(node);
        if (style.visibility === "hidden" || style.display === "none" || b.x + b.w <= 1 || b.x >= window.innerWidth - 1) continue;
        if (found) return;
        found = { node, b, color: style.backgroundColor, right: b.x + b.w / 2 >= chat.x + chat.w / 2 };
    }
    return found;
}

function progress(a: Animation) {
    return a.effect?.getComputedTiming().progress ?? (a.playState === "finished" ? 1 : 0);
}

function drawn(f: Flight) {
    if (!f.layout) return f.before;
    const { from, to, a } = f.layout, p = progress(a);
    const mix = (x: number, y: number) => x + (y - x) * p;
    return { x: mix(from.x, to.x), y: mix(from.y, to.y), w: mix(from.w, to.w), h: mix(from.h, to.h) };
}

function release(f = flight) {
    if (!f || flight !== f) return;
    flight = undefined;
    f.size?.disconnect(); f.tree?.disconnect();
    if (f.frame !== undefined) cancelAnimationFrame(f.frame);
    if (f.timer !== undefined) window.clearTimeout(f.timer);
    f.panel.cancel(); f.layout?.a.cancel(); f.ghost?.remove();
}

function disarm(p = pending) {
    if (!p || pending !== p) return;
    pending = undefined;
    p.observer.disconnect();
    if (p.raf !== undefined) cancelAnimationFrame(p.raf);
    if (p.timer !== undefined) window.clearTimeout(p.timer);
}

function stopEffects() { disarm(); release(); }

function animate(node: HTMLElement, frames: Keyframe[], duration: number) {
    try {
        const a = node.animate(frames, { duration, easing: ease, fill: "backwards" });
        void a.finished.catch(() => {});
        return a;
    } catch { }
}

function blank(host: HTMLElement, pane: Pane) {
    const ghost = document.createElement("div");
    ghost.className = "vc-glide-search-surface";
    ghost.inert = true;
    ghost.setAttribute("aria-hidden", "true");
    const { x, y, w, h } = pane.b;
    Object.assign(ghost.style, {
        position: "fixed", zIndex: "2", pointerEvents: "none", boxSizing: "border-box", contain: "strict",
        left: x + "px", top: y + "px", width: w + "px", height: h + "px",
        [pane.right ? "borderLeft" : "borderRight"]: "1px solid var(--border-subtle, rgba(128,128,128,.14))",
        backgroundColor: pane.color && !["rgba(0, 0, 0, 0)", "transparent"].includes(pane.color)
            ? pane.color : "var(--background-base-low, #202126)"
    });
    host.append(ghost);
    return ghost; // deliberately empty: no copies of queries, result messages, names or media
}

function rowItem(f: Flight) {
    const edge = f.pane.b.x + (f.pane.right ? f.pane.b.w : 0);
    for (let n: HTMLElement | null = f.main; n && n !== f.host; n = n.parentElement) {
        const row = n.parentElement;
        if (!row || row === f.host || n.contains(f.pane.node)) break;
        const style = getComputedStyle(row);
        if (!style.display.includes("flex") || !style.flexDirection.startsWith("row")) continue;
        const r = readBox(row);
        if (!r || Math.abs(r.x + (f.pane.right ? r.w : 0) - edge) > 24) continue;
        return n;
    }
}

function fit(f: Flight) {
    if (flight !== f || f.layout) return;
    if (route() !== f.route || !f.main.isConnected || reduced()) { release(f); return; }
    const to = readBox(f.main), from = f.before;
    if (!to) return;
    const dx = from.x - to.x, dw = from.w - to.w;
    if (Math.abs(dw) < 1 && Math.abs(dx) < 1 || Math.abs(dw) > f.pane.b.w + 40
        || Math.abs(dx) > f.pane.b.w + 40 || Math.abs(from.y - to.y) > 28) return;
    // Do not scale chat glyphs or snapshot the virtualized feed. Animate a single
    // flex compensation only when the native spacer really resized this chat.
    const ms = Math.max(f.minMs, f.ms - Number(f.panel.currentTime ?? 0));
    let a: Animation | undefined;
    if (Math.abs(dw) >= 1) {
        const item = rowItem(f);
        if (!item) return;
        const key = f.pane.right ? "marginRight" : "marginLeft";
        const base = parseFloat(getComputedStyle(item)[key]);
        if (!Number.isFinite(base)) return;
        a = animate(item, [{ [key]: base - dw + "px" }, { [key]: base + "px" }], ms);
        if (a) {
            const measured = readBox(f.main);
            if (!measured || Math.abs(measured.w - from.w) > Math.max(3, Math.abs(dw) * .32)) { a.cancel(); return; }
        }
    } else if (getComputedStyle(f.main).translate === "none" && !f.main.querySelector("video, canvas, iframe")) {
        a = animate(f.main, [{ translate: dx + "px 0px" }, { translate: "0px 0px" }], ms);
    }
    if (a) { f.layout = { a, from, to }; f.size?.disconnect(); }
}

function launch(p: Request, after: Pane | undefined) {
    const prior = flight, opening = !!after;
    const before = prior ? drawn(prior) : p.box;
    const pane = opening ? after : prior?.pane ?? p.old;
    if (!pane) { disarm(p); return; }
    const ratio = prior ? prior.from + (prior.to - prior.from) * progress(prior.panel) : opening ? 0 : 1;
    disarm(p); release(prior);
    // Drop the previous FLIP before sampling the native destination on reversal.
    const native = opening ? paneAt(p.host, p.main, readBox(p.main) ?? before) : pane;
    if (!native) return;
    const fraction = Math.max(0, Math.min(1, ratio)), end = opening ? 1 : 0;
    if (Math.abs(fraction - end) < .003) return;
    const ghost = opening ? undefined : blank(p.host, native);
    const frames = [fraction, end].map(v => {
        const d = (1 - v) * native.b.w;
        return {
            translate: (native.right ? d : -d) + "px 0px",
            clipPath: native.right ? "inset(0 " + d + "px 0 0)" : "inset(0 0 0 " + d + "px)",
            opacity: ghost ? .82 * v : .78 + .22 * v
        };
    });
    const ms = getMotionDuration(Math.max(100, 290 * Math.sqrt(Math.abs(end - fraction))));
    const media = opening && !!native.node.querySelector(hardMedia);
    const header = media && native.node.querySelector<HTMLElement>("header,[class*='searchHeader_']");
    const target = media ? header && !header.querySelector(hardMedia) ? header : undefined : ghost ?? native.node;
    if (!target) { ghost?.remove(); return; }
    const panel = animate(target, media ? [{ translate: "0px 5px" }, { translate: "0px 0px" }] : frames, ms);
    if (!panel) { ghost?.remove(); return; }
    const f: Flight = {
        host: p.host, route: p.route, main: p.main, pane: native, opening, from: fraction, to: end,
        before, panel, ms, minMs: getMotionDuration(75), ghost
    };
    flight = f; fit(f);
    // Route changes can unmount the entire channel in a later React commit,
    // after SelectedChannelStore's first notification. Do no geometry work here.
    f.tree = new MutationObserver(records => {
        if (flight !== f) return;
        if (route() !== f.route || !f.main.isConnected) { reset(); return; }
        if (opening && !media && records.some(record => f.pane.node.contains(record.target)
            && [...record.addedNodes].some(n => n instanceof Element && (n.matches(hardMedia) || n.querySelector(hardMedia))))) f.panel.cancel();
    });
    for (let ancestor = f.main.parentElement; ancestor; ancestor = ancestor.parentElement) {
        f.tree.observe(ancestor, { childList: true });
        if (ancestor === f.host) break;
    }
    // Only the actual panel needs deep observation, exclusively when a video
    // might mount inside its animated shell. Unrelated chat spam stays idle.
    if (opening && !media) f.tree.observe(f.pane.node, { subtree: true, childList: true });
    if (!f.layout && typeof ResizeObserver === "function") {
        f.size = new ResizeObserver(() => fit(f));
        f.size.observe(f.main);
        if (f.main.parentElement) f.size.observe(f.main.parentElement);
    }
    f.frame = requestAnimationFrame(() => { f.frame = undefined; fit(f); });
    void panel.finished.then(async () => {
        if (flight !== f) return;
        const layout = f.layout?.a;
        if (layout) await layout.finished.catch(() => {});
        release(f);
    }, () => { if (flight === f && !f.layout) release(f); });
    f.timer = window.setTimeout(() => release(f), ms + f.minMs + 100);
}

type Snapshot = { host: HTMLElement; main: HTMLElement; box: Box; rk: string; pane?: Pane; };
type Ticket = { ctx: string; rk: string; before: Set<HTMLElement>; cap: number; at: number; ready?: boolean; };
let known: Snapshot | undefined;
let dockWatch: MutationObserver | undefined;
let dockSize: ResizeObserver | undefined;
let rememberedRoute = "";
let lastInput: (Snapshot & { at: number; }) | undefined;
let results: Ticket | undefined;
let resultsWatch: MutationObserver | undefined;
let resultsTimer: number | undefined, resultsFrame: number | undefined;
const rowFlights = new Map<Animation, HTMLElement>();
let rowMedia: MutationObserver | undefined;

function read(): Snapshot | undefined {
    const rk = route(), host = document.getElementById("app-mount");
    if (!rk || !host) return;
    const main = known?.rk === rk && known.main.isConnected && eligible(known.main) ? known.main : mainPane(host);
    const box = main && readBox(main);
    if (main && box) return { rk, host, main, box, pane: paneAt(host, main, box) };
}

function forgetResults(cancel = false) {
    results = undefined;
    resultsWatch?.disconnect(); resultsWatch = undefined;
    if (resultsFrame !== undefined) cancelAnimationFrame(resultsFrame);
    if (resultsTimer !== undefined) window.clearTimeout(resultsTimer);
    resultsFrame = resultsTimer = undefined;
    if (cancel) {
        for (const a of rowFlights.keys()) a.cancel();
        rowFlights.clear(); rowMedia?.disconnect(); rowMedia = undefined;
    }
}

function remember(s: Snapshot | undefined) {
    dockWatch?.disconnect(); dockSize?.disconnect();
    dockWatch = undefined; dockSize = undefined;
    known = s;
    if (!s?.pane || reduced()) return;
    const pane = s.pane.node;
    // Watch only the dock and its parent chain. Incoming chat messages, search
    // suggestions, typing and scrolling the timeline do not invoke this observer.
    dockWatch = new MutationObserver(() => {
        if (!preference || reduced() || route() !== s.rk) { reset(); return; }
        if (pending) { check(pending); return; }
        if (!pane.isConnected || !eligible(pane) || getComputedStyle(pane).visibility === "hidden") {
            const next = read();
            if (next?.pane) {
                // The native lazy SearchResults loader can be replaced during its
                // entrance. Continue at the displayed offset, not from scratch.
                if (flight?.opening && flight.pane.node === pane && next.main === s.main) watchEdge(next, true);
                else remember(next);
                return;
            }
            if (next?.main === s.main) watchEdge(s, false);
        }
    });
    for (let n: HTMLElement | null = pane; n; n = n.parentElement) {
        dockWatch.observe(n, n === s.host ? { childList: true } : {
            childList: n !== pane, attributes: true, attributeFilter: ["hidden", "aria-hidden", "class", "style"]
        });
        if (n === s.host) break;
    }
    if (typeof ResizeObserver === "function") {
        dockSize = new ResizeObserver(() => {
            if (known?.pane?.node !== pane || flight || pending || !eligible(pane) || !s.main.isConnected) return;
            s.box = readBox(s.main) ?? s.box;
            s.pane!.b = readBox(pane) ?? s.pane!.b;
        });
        // Callback captures this dock, so never reuse it for another search.
        dockSize.observe(pane); dockSize.observe(s.main);
    }
}

function reset() {
    stopEffects(); forgetResults(true); dockWatch?.disconnect(); dockSize?.disconnect();
    dockWatch = undefined; dockSize = undefined; known = undefined; lastInput = undefined;
}

function check(p: Request) {
    if (pending !== p) return;
    if (!preference || reduced() || route() !== p.route || !p.main.isConnected) { reset(); return; }
    const box = readBox(p.main) ?? p.box, pane = paneAt(p.host, p.main, box);
    if (!!pane !== p.opening) return;
    launch(p, pane);
    remember({ host: p.host, main: p.main, rk: p.route, box, pane });
    if (!pane) forgetResults(true);
}

function watchEdge(s: Snapshot, opening: boolean) {
    if (pending?.route === s.rk && pending.main === s.main && pending.opening === opening) { check(pending); return; }
    disarm();
    const p: Request = {
        host: s.host, main: s.main, route: s.rk, box: s.box, old: s.pane, opening,
        observer: new MutationObserver(changes => {
            if (changes.some(m => {
                if (m.type === "attributes") return m.target === s.pane?.node || m.target instanceof Element
                    && (m.target.matches(dock) || !!s.pane && m.target.contains(s.pane.node));
                return !(m.target instanceof Element && m.target.closest("[data-list-id='chat-messages'],[contenteditable='true']"));
            })) check(p);
        })
    };
    pending = p;
    check(p);
    if (pending !== p) return;
    p.observer.observe(s.host, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "aria-hidden", "class"] });
    p.raf = requestAnimationFrame(() => { p.raf = undefined; check(p); });
    p.timer = window.setTimeout(() => { disarm(p); }, 530);
}

function source() {
    if (!preference || reduced()) return;
    const fresh = read();
    if (!fresh) return;
    const seed = lastInput?.rk === fresh.rk && lastInput.main === fresh.main && performance.now() - lastInput.at < 650 ? lastInput : undefined;
    if (seed) return seed;
    if (known?.rk === fresh.rk && known.main === fresh.main && known.pane && !fresh.pane) return known;
    return fresh;
}

function contextMatches(id: string) {
    const parsed = /^\/channels\/(@me|\d+)\/(\d+)/.exec(route());
    if (!parsed) return false;
    const section = ChannelSectionStore as typeof ChannelSectionStore & { getCurrentSearchContextId?(): string | null; };
    const selected = section?.getCurrentSearchContextId?.();
    return selected ? id === selected : id === (parsed[1] === "@me" ? parsed[2] : parsed[1]) || id === parsed[2];
}

const resultRow = [
    "[class^='searchResultGroup_']", "[class*=' searchResultGroup_']",
    "[class^='searchResult_']", "[class*=' searchResult_']", "[data-list-item-id^='search-results___']",
    ":scope > ul > li", ":scope > [role='list'] > [role='listitem']"
].join(",");
const hardMedia = "video,canvas,iframe,object,embed,[contenteditable='true']";

function visible(pane: HTMLElement, cap: number) {
    const scroller = pane.querySelector<HTMLElement>(".scroller_QHVbp3,[class^='scroller_'],[class*=' scroller_']");
    if (!scroller) return [];
    const bounds = scroller.getBoundingClientRect(), selected: HTMLElement[] = [];
    let inspected = 0;
    // Native SearchResultListChannelResults: ul[role=group] > li with native
    // position/size/label metadata. Do not read the label or the message ID.
    const actual = scroller.querySelectorAll<HTMLElement>("ul[role='group'] > li[aria-posinset][aria-setsize][aria-labelledby]");
    for (const node of actual.length ? actual : scroller.querySelectorAll<HTMLElement>(resultRow)) {
        if (++inspected > 60 || selected.length >= cap) break;
        // Never animate a media row or anything in the main message feed.
        if (selected.some(n => n.contains(node)) || !node.isConnected || node.closest("[hidden],[aria-hidden='true']")
            || node.matches(hardMedia) || node.querySelector(hardMedia)) continue;
        const b = node.getBoundingClientRect();
        if (b.height >= 8 && b.width > 20 && b.bottom > bounds.top + 2 && b.top < bounds.bottom - 2) selected.push(node);
    }
    return selected;
}

function applyRows(t: Ticket, changed: boolean) {
    if (results !== t || !t.ready || route() !== t.rk || reduced()) return;
    const pane = known?.pane?.node;
    if (!pane?.isConnected || !eligible(pane)) return;
    const nodes = visible(pane, t.cap);
    if (!nodes.length || !changed && nodes.every(n => t.before.has(n))) return;
    forgetResults();
    const ms = getMotionDuration(185);
    for (const n of nodes) {
        const a = animate(n, [{ translate: "0px 4px", opacity: .8 }, { translate: "0px 0px", opacity: 1 }], ms);
        if (!a) continue;
        rowFlights.set(a, n);
        const done = () => {
            rowFlights.delete(a);
            if (!rowFlights.size) { rowMedia?.disconnect(); rowMedia = undefined; }
        };
        void a.finished.then(done, done);
    }
    if (rowFlights.size) {
        rowMedia?.disconnect();
        rowMedia = new MutationObserver(() => {
            for (const [a, node] of rowFlights) if (!node.isConnected || node.querySelector(hardMedia)) a.cancel();
        });
        for (const node of rowFlights.values()) rowMedia.observe(node, { childList: true, subtree: true });
    }
}

function startSearch(action: { ids?: unknown; }) {
    if (!Array.isArray(action.ids)) return;
    const ctx = action.ids.find(id => typeof id === "string" && contextMatches(id));
    if (!ctx) return;
    const s = source(); lastInput = undefined;
    if (!s) return;
    const existing = s.pane?.node, ambiguous = results && !results.ready && results.ctx === ctx;
    forgetResults(true);
    if (existing?.isConnected && !ambiguous) {
        const cap = isGlideEconomy() ? 2 : 4;
        results = { ctx, rk: s.rk, at: performance.now(), before: new Set(visible(existing, cap)), cap };
        resultsTimer = window.setTimeout(() => forgetResults(), 15000);
    }
    if (!s.pane) watchEdge(s, true);
    else if (!known?.pane) remember(s);
}

function succeeded(action: { data?: unknown; }) {
    const t = results;
    if (!t || t.ready || reduced() || route() !== t.rk || !Array.isArray(action.data)
        || !action.data.some(group => group?.id === t.ctx)) return;
    // Inspect only the scope ID, never group.messages, the query, or contents.
    t.ready = true;
    const pane = known?.pane?.node;
    if (!pane?.isConnected) { forgetResults(); return; }
    if (resultsTimer !== undefined) window.clearTimeout(resultsTimer);
    let modified = false;
    const schedule = () => {
        if (results !== t || resultsFrame !== undefined) return;
        resultsFrame = requestAnimationFrame(() => { resultsFrame = undefined; applyRows(t, modified); });
    };
    resultsWatch = new MutationObserver(changes => {
        modified ||= changes.some(m => {
            const el = m.target.nodeType === Node.ELEMENT_NODE ? m.target as Element : m.target.parentElement;
            return !!el?.closest(".scroller_QHVbp3,[class^='scroller_'],[class*=' scroller_']");
        });
        schedule();
    });
    resultsWatch.observe(pane, { subtree: true, childList: true, characterData: true });
    schedule();
    resultsTimer = window.setTimeout(() => forgetResults(), 220);
}

function clearSearch(action: { id?: unknown; }) {
    if (typeof action.id !== "string" || !contextMatches(action.id)) return;
    lastInput = undefined; forgetResults(true);
    const s = source();
    if (s?.pane) watchEdge(s, false);
}

function input(e: Event) {
    if (!preference || reduced() || !route() || !(e.target instanceof Element) || e.defaultPrevented) return;
    const keyboard = e instanceof KeyboardEvent;
    if (keyboard && (e.repeat || e.isComposing || !["Enter", "Escape"].includes(e.key))) return;
    if (!keyboard && e instanceof MouseEvent && e.button !== 0) return;
    // Input is only a pre-commit geometry seed. Typing, suggestion changes and
    // the generic selected toolbar icon cannot trigger a row/panel animation.
    const { target } = e;
    const inside = target.closest(dock) && target.closest("header,[class*='searchHeader_'],[class*='paginationDock_']");
    const field = target.closest("[role='search'],[role='searchbox'],[class^='searchBar_'],[class*=' searchBar_']");
    if (!inside && !field && !(keyboard && e.key === "Escape" && known?.pane)) return;
    const s = read();
    if (!s) return;
    lastInput = { ...s, at: performance.now() };
    if (s.pane && (keyboard && e.key === "Escape" || field && !keyboard)) watchEdge(s, false);
    else if (!s.pane && field && keyboard && e.key === "Enter") watchEdge(s, true);
}

function onRoute() {
    const rk = route();
    if (rememberedRoute !== rk) { reset(); rememberedRoute = rk; }
}
function onPreference() { if (reduced()) reset(); }
let resizeFrame: number | undefined;
function onResize() {
    // When search is closed there is no geometry to keep alive. The next
    // genuine SEARCH_MESSAGES_START/input captures a fresh native viewport.
    if ((!known?.pane && !flight && !pending && !results) || resizeFrame !== undefined) return;
    resizeFrame = requestAnimationFrame(() => { resizeFrame = undefined; reset(); remember(read()); });
}

export function startSearchMotion() {
    if (preference) return;
    preference = matchMedia("(prefers-reduced-motion: reduce)");
    preference.addEventListener("change", onPreference);
    rememberedRoute = route(); remember(read());
    AccessibilityStore?.addChangeListener(onPreference);
    SelectedChannelStore?.addChangeListener(onRoute);
    FluxDispatcher?.subscribe("SEARCH_MESSAGES_START", startSearch);
    FluxDispatcher?.subscribe("SEARCH_MESSAGES_SUCCESS", succeeded);
    FluxDispatcher?.subscribe("SEARCH_MESSAGES_CLEAR", clearSearch);
    document.addEventListener("click", input, true); document.addEventListener("keydown", input, true);
    window.addEventListener("popstate", onRoute); window.addEventListener("resize", onResize);
}

export function stopSearchMotion() {
    FluxDispatcher?.unsubscribe("SEARCH_MESSAGES_START", startSearch);
    FluxDispatcher?.unsubscribe("SEARCH_MESSAGES_SUCCESS", succeeded);
    FluxDispatcher?.unsubscribe("SEARCH_MESSAGES_CLEAR", clearSearch);
    SelectedChannelStore?.removeChangeListener(onRoute); AccessibilityStore?.removeChangeListener(onPreference);
    preference?.removeEventListener("change", onPreference);
    document.removeEventListener("click", input, true); document.removeEventListener("keydown", input, true);
    window.removeEventListener("popstate", onRoute); window.removeEventListener("resize", onResize);
    if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
    resizeFrame = undefined; preference = undefined; rememberedRoute = ""; reset();
}
