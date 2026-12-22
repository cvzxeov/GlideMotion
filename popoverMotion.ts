import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isProfilePopoutHandled } from "./profilePopoutMotion";

const cls = (name: string) => `:is([class^="${name}_"],[class*=" ${name}_"])`;
const hosts = cls("layerContainer") + ",.positionLayer_58b0l2,.positionLayer_dyDYQj";
const currentHosts = ".layerContainer_VVADeK,.positionLayer_58b0l2,.positionLayer_dyDYQj";
const picker = ".contentWrapper_58b0l2,.contentWrapper_dyDYQj";
const standalone = cls("emojiPicker");
const profile = ".user-profile-popout";
const menu = '[role="menu"]' + cls("menu") + ',[role="menu"]' + cls("submenu");
const panels = [menu, picker, standalone, profile].join(",");
const ignore = '[role="tooltip"],[aria-modal="true"],.user-profile-sidebar,.user-profile-modal-v2,[data-glide-tile],.vc-glide-settings,.vc-glide-quick';
const media = 'video,canvas,picture,img,iframe,[style*="url("]';
const items = '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]';
const nav = '.nav_58b0l2,.nav_dyDYQj,.header_-sZhZn,.header_vhuLMo,[role="tablist"]';

type Shape = { x: number; y: number; w: number; h: number; radius: string; color: string; };
type Surface = { node: HTMLElement; host: HTMLElement; kind: "menu" | "picker" | "profile"; tracks: Set<Animation>; shape?: Shape; closing: boolean; frame: number; };
const mounted = new Map<HTMLElement, Surface>();
const roots = new Map<HTMLElement, MutationObserver>();
let ancestry: MutationObserver | undefined;
let anchor: { x: number; y: number; at: number; } | undefined;
let pref: MediaQueryList | undefined;
let shell: { node: HTMLElement; track: Animation; } | undefined;
let frame = 0, later = 0, dismiss = -Infinity;

function reduced() {
    return !!(pref?.matches || AccessibilityStore?.useReducedMotion || document.documentElement.classList.contains("reduced-motion"));
}

function cancel(s: Surface) {
    cancelAnimationFrame(s.frame); s.frame = 0;
    for (const a of s.tracks) a.cancel();
    s.tracks.clear();
}

function clearShell() {
    if (!shell) return;
    shell.track.cancel();
    shell.node.remove();
    shell = undefined;
}

function track(s: Surface, node: HTMLElement, frames: Keyframe[], base: number, delay = 0) {
    if (s.tracks.size >= 5 || reduced()) return;
    const a = node.animate(frames, {
        duration: getMotionDuration(base), delay: delay ? getMotionDuration(delay) : 0,
        easing: "cubic-bezier(.2,.72,.24,1)", fill: "backwards"
    });
    s.tracks.add(a);
    void a.finished.then(() => s.tracks.delete(a), () => s.tracks.delete(a));
}

function measure(s: Surface) {
    if (s.kind !== "menu") return;
    const b = s.node.getBoundingClientRect();
    const st = getComputedStyle(s.node);
    if (b.width < 36 || b.width > 400 || b.height < 18 || b.height > 590 || st.visibility !== "visible"
        || !st.backgroundColor || st.backgroundColor === "transparent" || st.backgroundColor === "rgba(0, 0, 0, 0)") return;
    s.shape = { x: b.left, y: b.top, w: b.width, h: b.height, radius: st.borderRadius, color: st.backgroundColor };
}

function exitShell(s: Surface) {
    const b = s.shape;
    if (!b || !s.host.isConnected || reduced() || performance.now() - dismiss > 350 || document.hidden) return;
    clearShell();
    const node = document.createElement("div");
    node.inert = true;
    node.setAttribute("aria-hidden", "true");
    Object.assign(node.style, {
        position: "fixed", left: b.x + "px", top: b.y + "px", width: b.w + "px", height: b.h + "px",
        borderRadius: b.radius, backgroundColor: b.color, pointerEvents: "none", zIndex: "0", contain: "strict"
    });
    s.host.append(node);
    const track = node.animate([{ opacity: .20, scale: ".993" }, { opacity: 0, scale: ".97" }],
        { duration: Math.min(115, getMotionDuration(75)), easing: "ease-out", fill: "both" });
    shell = { node, track };
    const done = () => { node.remove(); if (shell?.node === node) shell = undefined; };
    void track.finished.then(done, done);
}

function chrome(s: Surface) {
    if (s.kind === "menu" && !s.node.querySelector(media)) return s.node;
    const query = s.kind === "picker" ? nav : s.kind === "profile"
        ? cls("headerButtons") + "," + cls("buttons") + ',[role="button"],button' : items;
    // Never scale a media grid, profile artwork, or a playing surface: animate only small native controls.
    for (const control of s.node.querySelectorAll<HTMLElement>(query)) {
        if (!control.matches(media) && !control.querySelector(media) && control.offsetWidth && control.offsetHeight) return control;
    }
}

function show(s: Surface, opening: boolean) {
    const target = chrome(s);
    if (!target || reduced() || document.hidden) return false;
    const b = target.getBoundingClientRect();
    if (b.width < 2 || b.height < 2 || b.right <= 0 || b.bottom <= 0 || b.left >= innerWidth || b.top >= innerHeight) return false;
    const a = anchor && performance.now() - anchor.at < 1250 ? anchor : undefined;
    const clamp = (x: number) => Math.min(1, Math.max(0, x));
    const x = a ? clamp((a.x - b.x) / b.width) : .5;
    const y = a ? clamp((a.y - b.y) / b.height) : .5;
    const origin = (x * 100) + "% " + (y * 100) + "%";
    const from = { transformOrigin: origin, translate: (x * 8 - 4) + "px " + (y * 8 - 4) + "px", scale: ".981", opacity: .70 };
    const rest = { transformOrigin: origin, translate: "0px 0px", scale: "1", opacity: 1 };
    track(s, target, opening ? [from, rest] : [rest, from], opening ? 164 : 88);
    if (opening && s.kind === "menu" && target === s.node) {
        let i = 0;
        for (const el of target.querySelectorAll<HTMLElement>(items)) {
            if (el.closest(menu) !== target || !el.offsetHeight) continue;
            track(s, el, [{ translate: "0 2px", opacity: .82 }, { translate: "0 0", opacity: 1 }], 112, i * 7);
            if (++i === 3) break;
        }
    }
    return true;
}

function discover(node: HTMLElement, host: HTMLElement, animate: boolean) {
    if (mounted.has(node) || mounted.size >= 4 || node.closest(ignore) || !node.isConnected) return;
    if (node.matches(standalone) && node.parentElement?.closest(picker)) return;
    if (node.matches(profile) && (node.parentElement?.closest(profile) || isProfilePopoutHandled(node))) return;
    if (node.closest('[aria-hidden="true"],[data-state="closed"]')) return;
    const kind = node.matches(menu) ? "menu" : node.matches(profile) ? "profile" : "picker";
    const s: Surface = { node, host, kind, tracks: new Set(), closing: false, frame: 0 };
    mounted.set(node, s);
    measure(s);
    if (animate) {
        clearShell();
        if (!reduced() && !show(s, true)) s.frame = requestAnimationFrame(() => {
            s.frame = 0;
            if (node.isConnected && !s.closing) show(s, true);
        });
    }
}

function inspect(node: HTMLElement, host: HTMLElement, animate: boolean) {
    // All descendants of an ignored native modal fail discover() too. Avoid
    // scanning source-preview batches from the native screen-share picker.
    if (node.closest(ignore)) return;
    if (node.matches(panels)) discover(node, host, animate);
    else for (const el of node.querySelectorAll<HTMLElement>(panels)) discover(el, host, animate);
}

function changes(records: MutationRecord[], host: HTMLElement) {
    let removed = false;
    const departed: Surface[] = [];
    for (const s of mounted.values()) if (s.host === host && !host.contains(s.node)) {
        cancel(s); mounted.delete(s.node); departed.push(s);
    }
    const before = mounted.size;
    for (const r of records) {
        if (!(r.target instanceof HTMLElement)) continue;
        if (r.type === "attributes") {
            if (r.target.matches('[role="menuitem"],[role="option"],[role="tab"]')) continue;
            for (const s of mounted.values()) if (s.host === host && (s.node === r.target || r.target.contains(s.node))) {
                const hidden = !!s.node.closest('[aria-hidden="true"],[data-state="closed"]');
                if (hidden !== s.closing) { s.closing = hidden; cancel(s); show(s, !hidden); }
            }
            if (!r.target.closest('[aria-hidden="true"],[data-state="closed"]')) {
                if (r.target.matches(panels)) discover(r.target, host, true);
                else if (r.target === host || r.target.matches(cls("layer"))) inspect(r.target, host, true);
            }
            continue;
        }
        // List virtualization and repeated image/tooltip mounts never start a fresh picker animation.
        const existing = r.target.closest<HTMLElement>(panels);
        if (existing && mounted.has(existing) && !existing.matches(menu)) continue;
        for (const node of r.addedNodes) if (node instanceof HTMLElement && !node.inert && !node.closest('[role="tooltip"]')) {
            if (existing && !node.matches(menu + "," + cls("submenuContainer") + "," + cls("layer"))) continue;
            inspect(node, host, true);
        }
        removed ||= r.removedNodes.length > 0;
    }
    if (removed && mounted.size === before && !mounted.size && departed.length === 1 && !departed[0].closing) exitShell(departed[0]);
}

function forgetDetached() {
    let removed = false;
    for (const [host, obs] of roots) if (!host.isConnected) {
        obs.disconnect(); roots.delete(host); removed = true;
        for (const s of mounted.values()) if (s.host === host) { cancel(s); mounted.delete(s.node); }
    }
    if (removed) watchAncestry();
}

function watchAncestry() {
    ancestry?.disconnect();
    ancestry = new MutationObserver(forgetDetached);
    for (const host of roots.keys()) for (let node = host.parentElement; node; node = node.parentElement) {
        ancestry.observe(node, { childList: true });
    }
}

function bind(animate: boolean) {
    forgetDetached();
    let added = false;
    for (const host of document.querySelectorAll<HTMLElement>(roots.size ? currentHosts : hosts)) {
        if (roots.has(host) || host.parentElement?.closest(hosts)) continue;
        const obs = new MutationObserver(records => changes(records, host));
        obs.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-hidden", "data-state"] });
        roots.set(host, obs); inspect(host, host, animate); added = true;
    }
    if (added) watchAncestry();
}

function input(e: Event) {
    if (!(e.target instanceof Element)) return;
    if (e instanceof KeyboardEvent) {
        if (e.key !== "Escape" && e.target.closest('input,textarea,[contenteditable="true"],[role="textbox"]')) return;
        if (!["Enter", " ", "ContextMenu", "F10", "Escape", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
        if (e.key !== "Escape" && e.target !== document.body) {
            const b = e.target.getBoundingClientRect();
            anchor = { x: b.left + b.width / 2, y: b.top + b.height / 2, at: performance.now() };
        }
    } else if (e instanceof MouseEvent && (e.clientX || e.clientY)) {
        anchor = { x: e.clientX, y: e.clientY, at: performance.now() };
    }
    clearShell(); dismiss = performance.now();
    for (const s of mounted.values()) if (s.kind === "menu" && !s.tracks.size) measure(s);
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; bind(true); });
    clearTimeout(later);
    later = window.setTimeout(() => { later = 0; bind(true); }, 200);
}

function resetVisuals() { clearShell(); for (const s of mounted.values()) cancel(s); }
function scroll() { resetVisuals(); dismiss = -Infinity; }

export function startPopoverMotion() {
    if (pref) return;
    pref = matchMedia("(prefers-reduced-motion: reduce)");
    pref.addEventListener("change", resetVisuals);
    AccessibilityStore?.addChangeListener(resetVisuals);
    for (const type of ["pointerdown", "contextmenu", "keydown"]) document.addEventListener(type, input, true);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", scroll);
    bind(false);
}

export function stopPopoverMotion() {
    if (!pref) return;
    pref.removeEventListener("change", resetVisuals);
    AccessibilityStore?.removeChangeListener(resetVisuals);
    pref = undefined;
    for (const type of ["pointerdown", "contextmenu", "keydown"]) document.removeEventListener(type, input, true);
    document.removeEventListener("scroll", scroll, true);
    window.removeEventListener("resize", scroll);
    cancelAnimationFrame(frame); clearTimeout(later); frame = later = 0;
    resetVisuals();
    for (const observer of roots.values()) observer.disconnect();
    ancestry?.disconnect(); ancestry = undefined;
    roots.clear(); mounted.clear(); anchor = undefined; dismiss = -Infinity;
}
