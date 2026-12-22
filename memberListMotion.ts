import { AccessibilityStore, SelectedChannelStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

// The native member scroller has its own dock and may mount in a portal.
// Never infer that a generic selected toolbar icon or generic <aside> is this list.
const dock = ".membersWrap_86es0b, [class^='membersWrap_'], [class*=' membersWrap_']";
const list = ".members_86es0b, [class^='members_'], [class*=' members_'], [data-list-id^='members-']";
const excluded = ".user-profile-sidebar, [role='dialog'], [data-popout-root], [class*='callContainer_'], [class*='channelChatWrapper_'], [class*='chatLayerWrapper_']";
const toolbar = "[aria-label]:is(button, [role='button'], [class^='iconWrapper_'], [class*=' iconWrapper_'])";
const mainSelector = "main[class*='chatContent_'], [role='main'][class*='chatContent_']";
const ease = "cubic-bezier(.22,.74,.19,1)";
const nativeWait = 500;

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
    return /^\/channels\/\d+\/\d+\/?$/.test(location.pathname) ? location.pathname : "";
}

function reduced() {
    return preference?.matches || AccessibilityStore?.useReducedMotion === true;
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
    const candidates = new Set<HTMLElement>();
    for (const memberList of host.querySelectorAll<HTMLElement>(dock)) candidates.add(memberList);
    if (!candidates.size) for (const memberList of host.querySelectorAll<HTMLElement>("[data-list-id^='members-']")) {
        const aside = memberList.closest<HTMLElement>("aside");
        if (aside) candidates.add(aside);
    }
    let pane: Pane | undefined;
    for (const wrap of candidates) {
        if (main.contains(wrap) || !eligible(wrap) || !wrap.querySelector(list) && !wrap.matches(list)) continue;
        // The themed dock can paint its own background/border outside the scroll node.
        const token = [...wrap.classList].find(name => name.startsWith("membersWrap_"));
        const parent = wrap.parentElement;
        const node = token && parent?.classList.contains("container_" + token.slice("membersWrap_".length)) ? parent : wrap;
        // A fresh or reversing entrance may still be translated completely outside
        // the viewport. Its own visual effect is not a native unmount.
        const b = flight?.opening && flight.pane.node === node ? flight.pane.b : readBox(node);
        if (!b || b.w > host.clientWidth + 4 || b.h < 35 || Math.min(b.y + b.h, chat.y + chat.h) - Math.max(b.y, chat.y) < 30) continue;
        const css = getComputedStyle(node);
        if (css.visibility === "hidden" || css.display === "none" || b.x + b.w <= 1 || b.x >= window.innerWidth - 1) continue;
        if (pane) return; // split view: no guessed target
        const right = b.x + b.w / 2 >= chat.x + chat.w / 2;
        pane = { node, b, right, color: css.backgroundColor };
    }
    return pane;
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
    ghost.className = "vc-glide-member-list-surface";
    ghost.inert = true;
    ghost.setAttribute("aria-hidden", "true");
    const { x, y, w, h } = pane.b;
    Object.assign(ghost.style, {
        position: "fixed", zIndex: "2", pointerEvents: "none", boxSizing: "border-box", contain: "strict",
        left: x + "px", top: y + "px", width: w + "px", height: h + "px",
        [pane.right ? "borderLeft" : "borderRight"]: "1px solid var(--border-subtle, rgba(128,128,128,.14))",
        backgroundColor: pane.color && !["rgba(0, 0, 0, 0)", "transparent"].includes(pane.color)
            ? pane.color : "var(--custom-channel-members-bg, var(--background-base-low, #202126))"
    });
    host.append(ghost);
    return ghost; // deliberately empty: no member names, avatars, video or private contents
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
    const panel = animate(ghost ?? native.node, frames, ms);
    if (!panel) { ghost?.remove(); return; }
    const f: Flight = {
        host: p.host, route: p.route, main: p.main, pane: native, opening, from: fraction, to: end,
        before, panel, ms, minMs: getMotionDuration(75), ghost
    };
    flight = f; fit(f);
    // Route changes can unmount the entire channel in a later React commit,
    // after SelectedChannelStore's first notification. Do no geometry work here.
    f.tree = new MutationObserver(() => {
        if (flight === f && (route() !== f.route || !f.main.isConnected)) stopEffects();
    });
    // Removal of the main itself or any of its ancestors is necessarily a direct
    // childList change on its parent. No subscription to message/voice row churn.
    for (let ancestor = f.main.parentElement; ancestor; ancestor = ancestor.parentElement) {
        f.tree.observe(ancestor, { childList: true });
        if (ancestor === f.host) break;
    }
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
    }, () => {});
    f.timer = window.setTimeout(() => release(f), ms + f.minMs + 100);
}

function check(p: Request) {
    if (pending !== p) return;
    if (route() !== p.route || !p.main.isConnected || reduced()) { stopEffects(); return; }
    const pane = paneAt(p.host, p.main, readBox(p.main) ?? p.box);
    if (!!pane === p.opening) launch(p, pane);
}

function capture(e: Event) {
    if (reduced() || !(e.target instanceof Element) || e.defaultPrevented) return;
    if (e instanceof MouseEvent && e.button !== 0 || e instanceof KeyboardEvent && (e.repeat || !["Enter", " "].includes(e.key))) return;
    const b = e.target.closest<HTMLElement>(toolbar);
    if (!b || b.closest(excluded)) return;
    const r = route();
    if (!r) return;
    const label = b.getAttribute("aria-label")?.trim() ?? "";
    if (!/^(?:(?:показать|скрыть) список участников|(?:show|hide|toggle) member list|member list)$/i.test(label)) return;
    const host = document.getElementById("app-mount");
    if (!host) return;
    const main = mainPane(host), box = main && readBox(main);
    if (!main || !box) return;
    if (pending?.main === main && pending.route === r) return; // keyboard activation may emit click
    disarm();
    const old = paneAt(host, main, box);
    const opening = /^(?:show|показать) /i.test(label) ? true : /^(?:hide|скрыть) /i.test(label) ? false : !old;
    if (opening === !!old) return; // stale label or a hidden unrelated dock
    const p: Request = {
        host, route: r, main, box, old, opening,
        observer: new MutationObserver(records => {
            // Observe only while waiting for this specific click's React commit.
            // Ignore character/text updates, row contents and unrelated feed changes.
            if (records.some(rec => {
                if (rec.type === "attributes") return rec.target === b || rec.target === old?.node
                    || rec.target instanceof Element && (!!old?.node && rec.target.contains(old.node) || rec.target.matches(dock + "," + list));
                if (rec.target instanceof Element && rec.target.closest("[data-list-id='chat-messages']")) return false;
                return rec.addedNodes.length > 0 || rec.removedNodes.length > 0;
            })) check(p);
        })
    };
    pending = p;
    p.observer.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-hidden", "hidden", "class", "style"] });
    p.raf = requestAnimationFrame(() => { p.raf = undefined; check(p); });
    p.timer = window.setTimeout(() => disarm(p), nativeWait);
}

function onRoute() {
    const r = route();
    if (pending && pending.route !== r || flight && flight.route !== r) stopEffects();
}

function onPreference() { if (reduced()) stopEffects(); }

export function startMemberListMotion() {
    if (preference) return;
    preference = matchMedia("(prefers-reduced-motion: reduce)");
    preference.addEventListener("change", onPreference);
    AccessibilityStore?.addChangeListener(onPreference);
    SelectedChannelStore?.addChangeListener(onRoute);
    window.addEventListener("popstate", onRoute);
    window.addEventListener("resize", stopEffects);
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
}

export function stopMemberListMotion() {
    document.removeEventListener("click", capture, true);
    document.removeEventListener("keydown", capture, true);
    window.removeEventListener("resize", stopEffects);
    window.removeEventListener("popstate", onRoute);
    SelectedChannelStore?.removeChangeListener(onRoute);
    AccessibilityStore?.removeChangeListener(onPreference);
    preference?.removeEventListener("change", onPreference);
    preference = undefined; stopEffects();
}
