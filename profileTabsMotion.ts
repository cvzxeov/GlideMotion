import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration, isFeatureEnabled } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

const listSelector = '.tabListScroller_y4ZEM5 [role="tablist"]';
const tabSelector = '.tabBarItem_y4ZEM5[role="tab"]';
const panelSelector = '.tabBarPanel_y4ZEM5[role="tabpanel"]';
const rowSelector = [
    ".tabPanelScroller_y4ZEM5 .row_wt-YD5", ".tabPanelScroller_y4ZEM5 .row__Bgzj0",
    "ul.grid_wsmVvi > li > .container_K8U7Ed > .card_D1PiH5.card_K8U7Ed",
    ".section_NcvRRg.section_bnpVhc > ul.cards_5rJzHy > li > article > .overlay_P1YEjQ.card_Bu4Al8"
].join(",");
const liveMedia = 'video,audio,canvas,iframe,object,embed,[contenteditable="true"]';
const ease = "cubic-bezier(.2,.72,.24,1)";

type Before = { tab: HTMLElement; panel: HTMLElement | null; rows: WeakSet<Element>; };
type Run = {
    tab: HTMLElement; list: HTMLElement; scope: HTMLElement; before?: Before;
    tracks: Set<Animation>; watch?: MutationObserver; raf: number; timer: number;
    line?: HTMLElement; masks: Animation[]; rowsDone: boolean; cap: number;
};

let selection: MutationObserver | undefined;
let pref: MediaQueryList | undefined;
let captured = new WeakMap<HTMLElement, Before>();
let run: Run | undefined;

function allowed() {
    return isFeatureEnabled("popovers") && !document.hidden && !pref?.matches
        && !AccessibilityStore?.useReducedMotion && !document.documentElement.classList.contains("reduced-motion");
}

function profileScope(list: HTMLElement): HTMLElement | null {
    // The full profile can itself be portaled. Never search another dialog or a global chat tabpanel.
    const host = list.closest<HTMLElement>('[role="dialog"],.user-profile-modal-v2,.user-profile-modal');
    for (let node = list.parentElement, depth = 0; node && depth < 9 && node !== document.body; node = node.parentElement, depth++) {
        if (node.id === "app-mount") break;
        if (node.querySelector(panelSelector) && node.querySelectorAll(listSelector).length === 1) return node;
        if (node === host) break;
    }
    return host?.querySelectorAll(listSelector).length === 1 ? host : null;
}

function panelFor(tab: HTMLElement, scope: HTMLElement): HTMLElement | null {
    const id = tab.getAttribute("aria-controls");
    const direct = id && document.getElementById(id);
    if (direct instanceof HTMLElement && scope.contains(direct) && direct.matches(panelSelector)
        && !direct.closest('[hidden],[aria-hidden="true"]')) return direct;
    for (const p of scope.querySelectorAll<HTMLElement>(panelSelector)) {
        if (p.closest('[hidden],[aria-hidden="true"]') || !p.getClientRects().length) continue;
        const label = p.getAttribute("aria-labelledby");
        if (id && p.id && p.id !== id || label && tab.id && !label.split(/\s+/).includes(tab.id)) continue;
        return p;
    }
    return null;
}

function capture(event: Event) {
    if (event instanceof KeyboardEvent && !["Enter", " ", "ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(tabSelector) : null;
    const list = target?.closest<HTMLElement>(listSelector);
    if (!list || !allowed()) return;
    const tab = list.querySelector<HTMLElement>(tabSelector + '[aria-selected="true"]');
    if (!tab) return;
    const old = captured.get(list);
    if (old?.tab === tab && event.type === "click") return;
    const scope = profileScope(list);
    if (!scope) return;
    const panel = panelFor(tab, scope);
    const rows = new WeakSet<Element>();
    // Native ARIA relates each selected tab to its new panel. Its outgoing
    // rows are never compared; don't enumerate a long friends/guilds list.
    if (panel && !tab.getAttribute("aria-controls") && !(tab.id && panel.getAttribute("aria-labelledby"))) {
        const batch = panel.querySelectorAll(rowSelector);
        for (let i = 0; i < Math.min(batch.length, 90); i++) rows.add(batch[i]);
    }
    captured.set(list, { tab, panel, rows });
}

function clearLine(s: Run) {
    for (const a of s.masks) a.cancel();
    s.masks = [];
    s.line?.remove();
    s.line = undefined;
}

function stopWatch(s: Run) {
    s.watch?.disconnect();
    s.watch = undefined;
    s.scope.removeEventListener("wheel", dismissOnScroll, true);
    s.scope.removeEventListener("touchmove", dismissOnScroll, true);
    s.scope.removeEventListener("scroll", dismissOnScroll, true);
    cancelAnimationFrame(s.raf);
    s.raf = 0;
    clearTimeout(s.timer);
    s.timer = 0;
}

function retire(s: Run) {
    stopWatch(s);
    clearLine(s);
    for (const a of s.tracks) a.cancel();
    s.tracks.clear();
    if (run === s) run = undefined;
}

function track(s: Run, a: Animation, done?: () => void) {
    s.tracks.add(a);
    const end = () => {
        s.tracks.delete(a);
        done?.();
        if (run === s && s.rowsDone && !s.tracks.size) retire(s);
    };
    void a.finished.then(end, end);
}

function lineTo(s: Run, from: DOMRect | undefined) {
    if (!from?.width) return;
    // Anchor inside the real scroll strip: it follows native horizontal tab scrolling.
    const strip = s.list.closest<HTMLElement>(".tabListScroller_y4ZEM5");
    if (!strip) return;
    const line = document.createElement("span");
    line.inert = true;
    line.setAttribute("aria-hidden", "true");
    line.dataset.glideProfileLine = "";
    Object.assign(line.style, {
        position: "absolute", left: "0", top: "0", height: "2px", width: "1px", pointerEvents: "none",
        margin: "0", padding: "0", border: "0", borderRadius: "2px", transformOrigin: "0 50%", zIndex: "1"
    });
    s.list.append(line);
    const b = s.tab.getBoundingClientRect(), anchor = line.getBoundingClientRect(), clip = strip.getBoundingClientRect();
    const scale = b.width / (s.tab.offsetWidth || b.width);
    if (!b.width || !scale || !anchor.width || !clip.width) { line.remove(); return; }
    // Reading native underline paint only, never profile text or user artwork. Hide only a genuine
    // selected underline during travel; leave focus rings, badges and native keyboard semantics intact.
    const paint = getComputedStyle(s.tab);
    let color = "var(--text-brand,var(--text-normal,currentColor))";
    const duration = getMotionDuration(245);
    if (parseFloat(paint.borderBottomWidth) > 0 && parseFloat(paint.borderBottomWidth) <= 5 && paint.borderBottomStyle !== "none"
        && paint.borderBottomColor !== "transparent" && paint.borderBottomColor !== "rgba(0, 0, 0, 0)") {
        color = paint.borderBottomColor;
        s.masks.push(s.tab.animate([{ borderBottomColor: "transparent" }, { borderBottomColor: "transparent" }], { duration, fill: "both" }));
    }
    for (const pseudo of ["::before", "::after"]) {
        const p = getComputedStyle(s.tab, pseudo), h = parseFloat(p.height);
        if (!p.content || p.content === "none" || p.content === "normal" || p.position !== "absolute" || !(h > 0 && h <= 5)
            || p.bottom === "auto" || parseFloat(p.bottom) > 5 || p.backgroundColor === "transparent" || p.backgroundColor === "rgba(0, 0, 0, 0)") continue;
        try {
            const effect = new KeyframeEffect(s.tab, [{ opacity: 0 }, { opacity: 0 }], { duration, fill: "both", pseudoElement: pseudo });
            if (effect.pseudoElement !== pseudo) continue;
            const mask = new Animation(effect, document.timeline);
            mask.play(); s.masks.push(mask);
            color = p.backgroundColor;
        } catch { /* Older Chromium: keep the native marker intact. */ }
    }
    const w = Math.max(2, b.width / scale);
    // If the previous tab has scrolled out of view, begin on the visible edge of this strip.
    const x = Math.max(clip.left - from.width, Math.min(clip.right, from.left));
    line.style.width = w + "px";
    line.style.background = color;
    line.style.left = (b.left - anchor.left) / scale + "px";
    line.style.top = (b.bottom - anchor.top) / scale - 2 + "px";
    s.line = line;
    track(s, line.animate([
        { transform: `translateX(${(x - b.left) / scale}px) scaleX(${Math.max(.05, from.width / b.width)})`, opacity: .78 },
        { transform: "translateX(0) scaleX(1)", opacity: 1 }
    ], { duration, easing: ease }), () => clearLine(s));
}

function showRows(s: Run) {
    s.raf = 0;
    if (run !== s) return;
    if (!allowed() || !s.list.isConnected || s.tab.getAttribute("aria-selected") !== "true") { retire(s); return; }
    const p = panelFor(s.tab, s.scope);
    if (!p) return;
    const scroll = p.querySelector<HTMLElement>(".tabPanelScroller_y4ZEM5") || p;
    const clip = scroll.getBoundingClientRect();
    if (!clip.height || !clip.width) return;
    const wired = !!(s.tab.id && p.getAttribute("aria-labelledby")?.split(/\s+/).includes(s.tab.id)
        || p.id && s.tab.getAttribute("aria-controls") === p.id);
    const visible: HTMLElement[] = [];
    let scanned = 0;
    for (const row of p.querySelectorAll<HTMLElement>(rowSelector)) {
        if (++scanned > 90) break;
        if (s.before?.panel === p && !wired && s.before.rows.has(row)) continue;
        if (row.closest('[hidden],[aria-hidden="true"]') || row.querySelector(liveMedia)) continue;
        const r = row.getBoundingClientRect();
        if (r.height > 0 && r.width > 0 && r.bottom > Math.max(clip.top, 0) && r.top < Math.min(clip.bottom, innerHeight)
            && r.right > Math.max(clip.left, 0) && r.left < Math.min(clip.right, innerWidth)) visible.push(row);
        if (visible.length >= s.cap) break;
    }
    if (!visible.length) return;
    s.rowsDone = true;
    stopWatch(s);
    for (let i = 0; i < visible.length; i++) {
        // Individual translate leaves Discord's CSS transform, GIF playback, sorting and interactions untouched.
        track(s, visible[i].animate([{ translate: "0 5px", opacity: .76 }, { translate: "0 0", opacity: 1 }], {
            duration: getMotionDuration(230), delay: getMotionDuration(i * 12), easing: ease, fill: "backwards"
        }));
    }
}

function switchTo(list: HTMLElement, tab: HTMLElement, oldTab?: HTMLElement) {
    const before = captured.get(list);
    captured.delete(list);
    const last = run;
    const previous = last?.list === list && last.line?.isConnected ? last.line : oldTab || before?.tab;
    if (!previous || previous === tab || !previous.isConnected) return;
    const origin = previous.getBoundingClientRect();
    if (last) retire(last);
    if (!allowed()) return;
    const scope = profileScope(list);
    if (!scope) return;
    const s: Run = { tab, list, scope, before: before?.tab === tab ? undefined : before, tracks: new Set(), masks: [], raf: 0, timer: 0, rowsDone: false, cap: isGlideEconomy() ? 2 : 5 };
    run = s;
    lineTo(s, origin);
    // Bounded wait for a lazy tab body. Observe this profile only, never global list churn or keystrokes.
    s.watch = new MutationObserver(() => { if (!s.raf) s.raf = requestAnimationFrame(() => showRows(s)); });
    s.watch.observe(scope, { childList: true, subtree: true });
    scope.addEventListener("wheel", dismissOnScroll, { capture: true, passive: true });
    scope.addEventListener("touchmove", dismissOnScroll, { capture: true, passive: true });
    scope.addEventListener("scroll", dismissOnScroll, true);
    s.timer = window.setTimeout(() => {
        s.rowsDone = true; stopWatch(s);
        if (!s.tracks.size) retire(s);
    }, 460);
    showRows(s);
}

function changed(records: MutationRecord[]) {
    const states = new Map<HTMLElement, { next?: HTMLElement; old?: HTMLElement; }>();
    for (const r of records) {
        const t = r.target;
        if (!(t instanceof HTMLElement) || !t.classList.contains("tabBarItem_y4ZEM5") || t.getAttribute("role") !== "tab") continue;
        const l = t.closest<HTMLElement>(listSelector);
        if (!l || !t.isConnected || r.oldValue === t.getAttribute("aria-selected")) continue;
        const p = states.get(l) || {};
        if (r.oldValue === "true" && t.getAttribute("aria-selected") === "false") p.old = t;
        if (r.oldValue === "false" && t.getAttribute("aria-selected") === "true") p.next = t;
        states.set(l, p);
    }
    for (const [list, s] of states) if (s.next) switchTo(list, s.next, s.old);
}

function dismissOnScroll(event: Event) {
    if (!run || !(event.target instanceof Node)) return;
    if (run.scope.contains(event.target) && !run.list.closest(".tabListScroller_y4ZEM5")?.contains(event.target)) {
        run.rowsDone = true;
        stopWatch(run);
        if (!run.tracks.size) retire(run);
    }
}

function prefChange() { if (run && !allowed()) retire(run); }

export function startProfileTabsMotion() {
    if (selection || !document.documentElement) return;
    pref = matchMedia("(prefers-reduced-motion: reduce)");
    pref.addEventListener("change", prefChange);
    selection = new MutationObserver(changed);
    selection.observe(document.documentElement, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["aria-selected"] });
    document.addEventListener("pointerdown", capture, true);
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
}

export function stopProfileTabsMotion() {
    selection?.disconnect(); selection = undefined;
    document.removeEventListener("pointerdown", capture, true);
    document.removeEventListener("click", capture, true);
    document.removeEventListener("keydown", capture, true);
    pref?.removeEventListener("change", prefChange); pref = undefined;
    if (run) retire(run);
    captured = new WeakMap();
}
