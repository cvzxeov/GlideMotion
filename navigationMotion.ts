import { AccessibilityStore, FluxDispatcher, SelectedChannelStore, SelectedGuildStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

const friends = "main.container_zrUwGA";
const requests = ".container_nMe-a6.chat_z_gUBg";
const feed = ".messagesWrapper_8AE1Qq, .messagesWrapper_UU236g";
const chatRoot = ".chat_z_gUBg:not(.container_nMe-a6)";
const callRoot = ".wrapper_hbKzX7:not(.minimum_hbKzX7, .popout_hbKzX7, .poppedOut_hbKzX7)"
    + ":has(.root_FowdXv, .videoGridWrapper_QKgWuD, .videoGrid_QKgWuD, .voiceCallWrapper_QKgWuD)";
const peopleRows = ".peopleListItem_y75PxA";
const requestRows = ".messageRequestItem_rRxPBT";
const embedded = "video, canvas, iframe, object, embed, [role='dialog'], [data-popout-root],"
    + " .wrapper_hbKzX7, .callContainer_hbKzX7, [data-glide-tile], [class^='userProfile_'], [class*=' userProfile_']";
const overlay = "[role='dialog'], [data-popout-root], .chatLayerWrapper_FrbQJp, [aria-hidden='true']";
const ease = "cubic-bezier(.22,.62,.22,1)";

type Route = { key: string; kind: "friends" | "requests" | "channel"; channel?: string; guild?: string; };
type Ticket = { direction?: number; route?: Route; kind: "page" | "tab" | "call" | "request"; was?: HTMLElement; row?: HTMLElement; seen: Set<HTMLElement>; cap: number; };
type EntryNavigation = EventTarget & { currentEntry?: { index?: number; }; };
type Direction = { from: string; to?: string; sign: number; until: number; };
let direction: Direction | undefined;
let nativeFrame: number | undefined;
let media: MediaQueryList | undefined;
let nav: EntryNavigation | undefined;
let address = "";
let probe: MutationObserver | undefined;
let tabs: MutationObserver | undefined;
let tablist: HTMLElement | undefined;
let tabId = "";
let lastPageCall: HTMLElement | undefined;
let modeHost: HTMLElement | undefined;
let callMode: MutationObserver | undefined;
let pending: Ticket | undefined;
let paint: number | undefined;
let inputFrame: number | undefined;
let expiry: number | undefined;
const running = new Map<Animation, { guard?: MutationObserver; chat: boolean; }>();

function route(at = location.pathname): Route | undefined {
    const path = at.replace(/\/+$/, "");
    if (path === "/channels/@me") return { key: path, kind: "friends" };
    if (path === "/message-requests") return { key: path, kind: "requests" };
    // Message permalinks in the same channel are scroll jumps, not page switches.
    const m = /^\/channels\/(@me|\d+)(?:\/(\d+))?(?:\/\d+)?$/.exec(path);
    if (!m) return;
    return { key: "/channels/" + m[1] + (m[2] ? "/" + m[2] : ""), kind: "channel", guild: m[1], channel: m[2] };
}

function reduced() {
    return media?.matches || AccessibilityStore?.useReducedMotion || document.documentElement.classList.contains("reduce-motion");
}

function visible(node: HTMLElement) {
    if (!node.isConnected || node.closest("[role=dialog], [data-popout-root], [aria-hidden=true]")) return false;
    if (node.closest(".chatLayerWrapper_FrbQJp") && !node.closest(".chat_S4eA6_")) return false;
    const rect = node.getBoundingClientRect();
    return rect.width >= 4 && rect.height >= 4 && rect.bottom > 0 && rect.right > 0
        && rect.top < window.innerHeight && rect.left < window.innerWidth && getComputedStyle(node).visibility === "visible";
}

function first(root: ParentNode, selector: string) {
    const candidate = root.querySelector<HTMLElement>(selector);
    if (!candidate || visible(candidate)) return candidate ?? undefined;
    // Keep the hidden-portal fallback, without allocating a NodeList/array
    // of every matching row in the common single-visible-candidate path.
    for (const other of root.querySelectorAll<HTMLElement>(selector)) if (other !== candidate && visible(other)) return other;
}

function mountedCall() {
    const app = document.getElementById("app-mount");
    return app ? first(app, callRoot) : undefined;
}

function bindMode(candidate?: HTMLElement) {
    if (candidate === modeHost && candidate?.isConnected) return;
    callMode?.disconnect();
    modeHost = candidate;
    if (!candidate) return;
    let minimum = candidate.classList.contains("minimum_hbKzX7");
    callMode = new MutationObserver(() => {
        if (!candidate.isConnected || pending?.kind === "page" || document.hidden || reduced()) return;
        const next = candidate.classList.contains("minimum_hbKzX7");
        if (next === minimum) return;
        minimum = next;
        begin("call", route(), next ? candidate : undefined);
    });
    callMode.observe(candidate, { attributes: true, attributeFilter: ["class"] });
}

function stopPaint() {
    for (const [effect, entry] of running) {
        entry.guard?.disconnect();
        effect.cancel();
    }
    running.clear();
}

function done() {
    probe?.disconnect();
    probe = undefined;
    if (paint !== undefined) window.cancelAnimationFrame(paint);
    if (expiry !== undefined) window.clearTimeout(expiry);
    paint = expiry = undefined;
    pending = undefined;
}

// Avoid a second entrance for the initial message batch of a routed channel.
export function isNavigationAnimating() {
    if (pending?.kind === "page" && pending.route?.kind === "channel") return true;
    for (const entry of running.values()) if (entry.chat) return true;
    return false;
}

function reveal(t: Ticket, node: HTMLElement | undefined, options: { chat?: boolean; large?: boolean; order?: number; } = {}) {
    if (!node || t.seen.has(node) || !visible(node) || node.querySelector(embedded) || node.matches(embedded)) return false;
    // Do not dim the player, app root or focus grid. Call controls are separate small leaves.
    if (node.closest(".videoWrapper_7NOr2f, .wrapper_rfWwnu, [data-glide-tile]")) return false;
    const opacity = Number.parseFloat(getComputedStyle(node).opacity);
    if (!Number.isFinite(opacity) || opacity <= .05) return false;
    t.seen.add(node);
    const large = !!options.large;
    try {
        const effect = node.animate([
            { opacity: opacity * (large ? .86 : .79), translate: t.direction ? (t.direction * (large ? 14 : 8)) + "px 3px" : "0 " + (large ? 9 : 6) + "px" },
            { opacity, translate: "0 0" }
        ], { duration: getMotionDuration(large ? 330 : 270), delay: getMotionDuration((options.order ?? 0) * 13), easing: ease, fill: "backwards" });
        const release = () => {
            running.get(effect)?.guard?.disconnect();
            running.delete(effect);
        };
        // A newly mounted video or profile must stay sharp even mid-transition.
        const guard = large ? new MutationObserver(records => {
            if (records.some(r => Array.from(r.addedNodes).some(el => el instanceof Element
                && (el.matches(embedded) || !!el.querySelector(embedded))))) effect.cancel();
        }) : undefined;
        guard?.observe(node, { childList: true, subtree: true });
        running.set(effect, { guard, chat: !!options.chat });
        void effect.finished.then(release, release);
        return true;
    } catch { return false; }
}

function rows(t: Ticket, root: Element, selector: string, chat = false) {
    let count = 0;
    for (const node of root.querySelectorAll<HTMLElement>(selector)) {
        if (reveal(t, node, { order: count, chat }) && ++count >= t.cap) break;
    }
    return count > 0;
}

function tabKey(list: HTMLElement) {
    const selected = list.querySelector<HTMLElement>("[role=tab][aria-selected=true]");
    if (!selected) return "";
    const id = selected.getAttribute("aria-controls") || selected.id;
    return id || String(Array.prototype.indexOf.call(list.querySelectorAll("[role=tab]"), selected));
}

function bindTabs(r?: Route) {
    const app = document.getElementById("app-mount");
    const selector = r?.kind === "friends" ? friends + " .tabBar_zrUwGA"
        : r?.kind === "requests" ? requests + " [role=tablist]" : undefined;
    const list = app && selector ? first(app, selector) : undefined;
    if (list === tablist) return;
    tabs?.disconnect();
    tablist = list;
    tabId = list ? tabKey(list) : "";
    if (!list) return;
    tabs = new MutationObserver(records => {
        if (tablist !== list || !list.isConnected) return;
        // Count badges and icons update under tab buttons; aria-selected and
        // replacing the actual button are the only relevant changes here.
        if (records.every(r => r.type === "childList" && r.target instanceof Element && r.target.closest("[role=tab]"))) return;
        const key = tabKey(list);
        if (!key || key === tabId) return;
        const previous = tabId;
        tabId = key;
        if (previous && pending?.kind !== "page") begin("tab", route());
    });
    // Friend activity, message counts and avatar updates are not tab changes.
    tabs.observe(list, { subtree: true, attributes: true, attributeFilter: ["aria-selected"], childList: true });
}

function callChrome(t: Ticket, stage: HTMLElement) {
    if (stage === t.was) return false;
    const header = first(stage, ".headerWrapper_hbKzX7");
    if (header && reveal(t, header)) return true;
    return reveal(t, first(stage, ".rightTrayIcon_hbKzX7"));
}

function paintTicket(t: Ticket) {
    if (!media || pending !== t || document.hidden || reduced()) { done(); return; }
    const app = document.getElementById("app-mount");
    if (!app) return;
    const current = route();
    if (t.kind === "request") {
        if (current?.kind !== "requests") { done(); return; }
        const preview = first(app, ".chat_S4eA6_");
        if (!preview || preview === t.was && !t.row?.classList.contains("active_rRxPBT")) return;
        if (!reveal(t, preview, { large: true })) rows(t, preview, "[id^='message-content-']");
        done();
        return;
    }
    if (t.kind === "call") {
        const stage = mountedCall();
        if (stage && callChrome(t, stage)) { lastPageCall = stage; bindMode(stage); done(); }
        else if (!stage && t.was) {
            // Same channel: Discord may collapse its call over an already mounted chat.
            const pane = first(app, chatRoot);
            const list = pane && first(pane, feed);
            if (list && (reveal(t, list, { large: true, chat: true }) || rows(t, list, "[id^='message-content-']", true))) {
                lastPageCall = undefined;
                done();
            }
        }
        return;
    }
    if (!current || t.route?.key !== current.key) { onRoute(); return; }
    bindTabs(current);
    if (current.kind === "friends" || current.kind === "requests") {
        const friendly = current.kind === "friends";
        const pane = first(app, friendly ? friends : requests);
        if (!pane) return;
        const people = friendly ? first(pane, ".peopleColumn_zrUwGA") : undefined;
        let found = false;
        if (t.kind === "page" && friendly) {
            found = reveal(t, people, { large: true });
            const now = first(pane, ".nowPlayingColumn_zrUwGA");
            if (now && !reveal(t, now, { large: true, order: 1 })) reveal(t, first(now, "h2, h3"));
        }
        if (!found) found = rows(t, people ?? pane, friendly ? peopleRows : requestRows);
        if (!found) found = reveal(t, first(people ?? pane, friendly
            ? ".emptyStateContainer_wVFOQW, .emptyStateContainer_Bb-Yop, .sectionTitle_wVFOQW, .searchBar_wVFOQW, h2"
            : ".emptyStateContainer_0O5PEW, .sectionTitle_nMe-a6, .sectionTitle_JCy8Yl"));
        if (!found && people && t.kind === "tab") found = reveal(t, people, { large: true });
        if (found) done();
        return;
    }
    const selected = SelectedChannelStore?.getChannelId(current.guild === "@me" ? null : current.guild);
    if (current.channel && selected && selected !== current.channel) return;
    const chat = first(app, chatRoot);
    const stage = mountedCall();
    bindMode(stage ?? app.querySelector<HTMLElement>(".wrapper_hbKzX7.minimum_hbKzX7") ?? undefined);
    let call = false;
    if (stage && stage !== t.was) call = callChrome(t, stage);
    if (!chat) { if (call) { lastPageCall = stage; done(); } return; }
    const body = first(chat, ".chatContent_z_gUBg");
    const list = body && first(body, feed);
    if (list && current.channel) {
        const id = /^chat-messages-(\d+)-\d+$/.exec(list.querySelector("[id^='chat-messages-']")?.id ?? "")?.[1];
        if (id && id !== current.channel) return; // outgoing virtual list still mounted
    }
    const head = first(chat, "section.container_ybUK7Z .title_ybUK7Z, .title_z_gUBg .channelIcon_ybUK7Z");
    reveal(t, head, { chat: true });
    if (list) {
        if (!reveal(t, list, { large: true, chat: true })) {
            // Inline player present: move a few actual text blocks, never its media row.
            rows(t, list, "[id^='message-content-']", true);
        }
        done();
    } else if (call) done();
    if (list || call) lastPageCall = stage;
}

function schedule() {
    if (paint !== undefined || !pending) return;
    paint = window.requestAnimationFrame(() => { paint = undefined; if (pending) paintTicket(pending); });
}

function begin(kind: Ticket["kind"], r?: Route, was?: HTMLElement, row?: HTMLElement, sign?: number) {
    done();
    if (kind !== "call") stopPaint();
    if (!media || reduced() || document.hidden) return;
    pending = { route: r, kind, was, row, direction: sign, seen: new Set(), cap: isGlideEconomy() ? 2 : 4 };
    const app = document.getElementById("app-mount");
    if (app) {
        // Only while a genuine route/tab/possible native call handoff is pending.
        probe = new MutationObserver(schedule);
        probe.observe(app, { subtree: true, childList: true, attributes: true,
            attributeFilter: kind === "call" ? ["hidden", "aria-hidden", "class", "style"] : ["id", "hidden", "aria-hidden", "class"] });
    }
    expiry = window.setTimeout(done, kind === "call" ? 550 : 800);
    schedule();
}

function onRoute() {
    if (!media) return;
    const r = route();
    const key = r?.key ?? "";
    if (key !== address) {
        const sign = direction?.from === address && direction.until > performance.now() && (!direction.to || direction.to === key) ? direction.sign : undefined;
        direction = undefined;
        address = key;
        bindTabs(r);
        if (r) begin("page", r, lastPageCall, undefined, sign);
        else { done(); stopPaint(); }
        if (r?.kind !== "channel") lastPageCall = undefined;
    } else if (pending) schedule();
}

function sideButton(event: MouseEvent) {
    if (!media || reduced()) return;
    if (event.button !== 3 && event.button !== 4) { direction = undefined; return; }
    // A real renderer route change must follow the hint. The buttons themselves are always native.
    direction = { from: address, sign: event.button === 3 ? -1 : 1, until: performance.now() + 700 };
}

function historyIntent(event: Event) {
    const next = event as Event & { navigationType?: string; destination?: { url?: string; index?: number; }; };
    if (next.navigationType !== "traverse" || !next.destination?.url) return;
    const dest = new URL(next.destination.url, location.href);
    const from = nav?.currentEntry?.index, to = next.destination.index, page = route(dest.pathname);
    if (dest.origin !== location.origin || !page || page.key === address || typeof to !== "number" || typeof from !== "number" || to === from) return;
    direction = { from: address, to: page.key, sign: Math.sign(to - from), until: performance.now() + 850 };
}

function nativeRoute() {
    onRoute();
    if (!media || nativeFrame !== undefined) return;
    // Electron can announce a selected tab before the browser address and React commit.
    nativeFrame = requestAnimationFrame(() => { nativeFrame = undefined; onRoute(); });
}

function onClick(event: Event) {
    if (!(event.target instanceof Element) || event.target.closest(overlay)) return;
    const host = event.target.closest<HTMLElement>(".wrapper_hbKzX7:not(.popout_hbKzX7, .poppedOut_hbKzX7)");
    if (host) bindMode(host);
    const request = event.target.closest<HTMLElement>(requestRows);
    if (request && route()?.kind === "requests" && request.closest(requests) && !event.target.closest("button")) {
        const app = document.getElementById("app-mount");
        const before = app ? first(app, ".chat_S4eA6_") : undefined;
        if (!before || !request.classList.contains("active_rRxPBT")) begin("request", route(), before, request);
    }
    if (event.target.closest(".tabBar_zrUwGA, .container_nMe-a6 [role=tablist]")) bindTabs(route());
    if (!event.target.closest("a[href], [role=link], [data-list-item-id]")) return;
    if (inputFrame !== undefined) return;
    // Fallback for environments without Navigation API. No synthetic click or navigation.
    inputFrame = window.requestAnimationFrame(() => { inputFrame = undefined; onRoute(); });
}

function onDoubleClick(event: MouseEvent) {
    if (!media || reduced() || !(event.target instanceof Element) || event.button !== 0
        || event.target.closest(overlay + ",input,textarea,[contenteditable=true]")) return;
    const call = mountedCall();
    if (!pending && (!call || call.contains(event.target))) begin("call", route(), call);
}

function onScrollInput(event: Event) {
    if (!running.size || !(event.target instanceof Element) || !event.target.closest(feed)) return;
    // Native wheel/touch takes control immediately. Programmatic list scroll on mount is not user input.
    for (const [effect, entry] of running) if (entry.chat) effect.cancel();
}

function preference() {
    if (document.hidden || reduced()) { done(); stopPaint(); }
    else { onRoute(); bindTabs(route()); }
}

export function startNavigationMotion() {
    if (media) return;
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    address = route()?.key ?? "";
    lastPageCall = mountedCall();
    bindMode(lastPageCall ?? document.querySelector<HTMLElement>("#app-mount .wrapper_hbKzX7.minimum_hbKzX7") ?? undefined);
    bindTabs(route());
    nav = (window as unknown as { navigation?: EntryNavigation; }).navigation;
    nav?.addEventListener("navigate", historyIntent);
    nav?.addEventListener("currententrychange", nativeRoute);
    FluxDispatcher?.subscribe("ROUTE_CHANGED", nativeRoute);
    document.addEventListener("pointerdown", sideButton, { capture: true, passive: true });
    document.addEventListener("mousedown", sideButton, { capture: true, passive: true });
    SelectedChannelStore?.addChangeListener(onRoute);
    SelectedGuildStore?.addChangeListener(onRoute);
    AccessibilityStore?.addChangeListener(preference);
    media.addEventListener("change", preference);
    window.addEventListener("popstate", nativeRoute);
    document.addEventListener("click", onClick, true);
    document.addEventListener("dblclick", onDoubleClick, true);
    document.addEventListener("wheel", onScrollInput, { capture: true, passive: true });
    document.addEventListener("touchmove", onScrollInput, { capture: true, passive: true });
    document.addEventListener("visibilitychange", preference);
}

export function stopNavigationMotion() {
    nav?.removeEventListener("navigate", historyIntent);
    nav?.removeEventListener("currententrychange", nativeRoute);
    FluxDispatcher?.unsubscribe("ROUTE_CHANGED", nativeRoute);
    document.removeEventListener("pointerdown", sideButton, true);
    document.removeEventListener("mousedown", sideButton, true);
    if (nativeFrame !== undefined) cancelAnimationFrame(nativeFrame);
    nativeFrame = direction = undefined;
    nav = undefined;
    SelectedChannelStore?.removeChangeListener(onRoute);
    SelectedGuildStore?.removeChangeListener(onRoute);
    AccessibilityStore?.removeChangeListener(preference);
    media?.removeEventListener("change", preference);
    media = undefined;
    window.removeEventListener("popstate", nativeRoute);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("dblclick", onDoubleClick, true);
    document.removeEventListener("wheel", onScrollInput, true);
    document.removeEventListener("touchmove", onScrollInput, true);
    document.removeEventListener("visibilitychange", preference);
    tabs?.disconnect();
    callMode?.disconnect();
    callMode = modeHost = undefined;
    tabs = tablist = lastPageCall = undefined;
    if (inputFrame !== undefined) window.cancelAnimationFrame(inputFrame);
    inputFrame = undefined;
    done();
    stopPaint();
}
