import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

const popout = ".layer_VVADeK > :is(.animatorRight_98D4cN,.animatorLeft_98D4cN,.animatorTop_98D4cN,.animatorBottom_98D4cN,.animatorCenter_98D4cN)"
    + "[data-popout-animating]:has(> [role='dialog'] > .user-profile-popout.outer_P1YEjQ)";
const modal = ".focusLock__KoJTP[role='dialog'] > .root_ZhNJfE.root__KoJTP:has(> div > .layoutContainer_s3DB6Y)";
const popMark = "data-glide-profile-popout";
const modalMark = "data-glide-profile-modal";
const shift = "--glide-profile-modal-shift";
const dialog = "> [role='dialog']";
const ease = "cubic-bezier(.19,.82,.22,1)";
const portal = ".layer_VVADeK,.layerContainer_VVADeK,.focusLock__KoJTP";
const candidate = popout + "," + modal;

const popouts = new Set<HTMLElement>();
let seenPopouts = new WeakSet<HTMLElement>();
const modals = new Map<HTMLElement, { lock: HTMLElement; observer: MutationObserver; }>();
let tree: MutationObserver | undefined;
let pref: MediaQueryList | undefined;
let stylesheet: HTMLStyleElement | undefined;

export function isProfilePopoutHandled(node: HTMLElement) {
    return !!tree && node.matches(".user-profile-popout.outer_P1YEjQ") && !!node.parentElement?.parentElement?.matches(popout);
}

function css() {
    // The edit panel's native React transition retains its DOM / restores focus after 300 ms.
    // Replace its CSS timing, never extend lifetimes or touch the scroller's own tab track.
    const ms = (base: number, cap: number) => Math.min(cap, getMotionDuration(base));
    const p = popout + "[" + popMark + "]";
    const edit = modal + " > div > .layoutContainer_s3DB6Y.isAnimating_s3DB6Y";
    const panel = edit + " .editingPanel_s3DB6Y";
    const inside = " .panelInner_BfN7RR:not(.panelInner_BfN7RR .panelInner_BfN7RR)";
    return `
@media (prefers-reduced-motion: no-preference) {
    ${p} {
        transform: none !important;
        transition: none !important;
        opacity: 1 !important;
    }
    ${p} ${dialog} {
        --glide-popup-x: 0px;
        --glide-popup-y: -9px;
        animation: glideProfileArrival ${ms(175, 270)}ms ${ease} backwards;
    }
    ${p}.animatorRight_98D4cN ${dialog} { --glide-popup-x: 13px; --glide-popup-y: 1px; }
    ${p}.animatorLeft_98D4cN ${dialog} { --glide-popup-x: -13px; --glide-popup-y: 1px; }
    ${p}.animatorTop_98D4cN ${dialog} { --glide-popup-y: -12px; }
    ${p}.animatorBottom_98D4cN ${dialog} { --glide-popup-y: 12px; }
    @keyframes glideProfileArrival {
        from { translate: var(--glide-popup-x) var(--glide-popup-y); opacity: .48; }
        to { translate: 0 0; opacity: 1; }
    }
    ${modal}[${modalMark}] {
        /* Native scale is replaced, not compounded. Keep its alpha and render lifetime. */
        transform: none !important;
        translate: 0 var(${shift}, 0px);
    }
    .full-motion ${edit}, .full-motion ${panel},
    .full-motion ${edit} .profileContentOuter_s3DB6Y {
        transition-timing-function: ${ease};
    }
    .full-motion ${panel}, .full-motion ${edit} .editingPanelExpandButtonDefaultContainer_s3DB6Y {
        animation-timing-function: ${ease};
    }
    .full-motion ${panel}${inside} {
        opacity: 0;
        transition: opacity ${ms(180, 260)}ms ${ease};
    }
    .full-motion ${panel}.isExpanded_s3DB6Y${inside} { opacity: 1; }
    @starting-style {
        .full-motion ${panel}.isExpanded_s3DB6Y${inside} { opacity: .58; }
    }
}
`;
}

function reduced() {
    return pref?.matches || AccessibilityStore?.useReducedMotion === true;
}

function removePopout(node: HTMLElement) {
    node.removeAttribute(popMark);
    popouts.delete(node);
}

function dropModal(node: HTMLElement) {
    const m = modals.get(node);
    if (!m) return;
    m.observer.disconnect();
    m.lock.style.removeProperty(shift);
    node.removeAttribute(modalMark);
    modals.delete(node);
}

function watchModal(node: HTMLElement) {
    if (modals.has(node) || modals.size >= 4) return;
    const lock = node.parentElement;
    if (!lock) return;
    // The inline transform is the public renderer's native open/close progress.
    // Reflect only the verified scale(.7..1) into a short slide; leave all inline state intact.
    function reflect() {
        const match = /^scale\((0(?:\.\d+)?|1(?:\.0+)?)\)$/.exec(node.style.transform);
        const scale = match && Number(match[1]);
        if (typeof scale !== "number" || scale < .695 || scale > 1 || reduced()) {
            node.removeAttribute(modalMark);
            lock!.style.removeProperty(shift);
            return;
        }
        const remaining = Math.min(1, (1 - scale) / .3);
        const value = Math.round(remaining ** 1.15 * 15 * 100) / 100 + "px";
        if (lock!.style.getPropertyValue(shift) !== value) lock!.style.setProperty(shift, value);
        if (!node.hasAttribute(modalMark)) node.setAttribute(modalMark, "");
    }

    const observer = new MutationObserver(reflect);
    observer.observe(node, { attributes: true, attributeFilter: ["style"] });
    modals.set(node, { lock, observer });
    reflect();
}

function admit(node: HTMLElement) {
    if (!node.isConnected || reduced()) return;
    if (node.matches(modal)) { watchModal(node); return; }
    if (seenPopouts.has(node) || popouts.size >= 4 || !node.matches(popout)) return;
    seenPopouts.add(node);
    popouts.add(node);
    node.setAttribute(popMark, "");
}

function inspect(node: HTMLElement, scanned: Set<HTMLElement>) {
    if (node.matches(candidate)) admit(node);
    const scope = node.closest<HTMLElement>(portal);
    if (scope) {
        // A single React commit can attach many preview nodes to the same modal.
        // The entire committed portal is already visible to the first scan.
        if (scanned.has(scope)) return;
        scanned.add(scope);
        const owner = node.closest<HTMLElement>(".root_ZhNJfE, [data-popout-animating]");
        if (owner?.matches(candidate)) admit(owner);
        for (const root of scope.querySelectorAll<HTMLElement>(candidate)) admit(root);
    } else if (node.querySelector(portal)) {
        for (const root of node.querySelectorAll<HTMLElement>(candidate)) admit(root);
    }
}

function mutations(records: MutationRecord[]) {
    for (const node of popouts) if (!node.isConnected || !node.matches(popout)) removePopout(node);
    for (const node of modals.keys()) if (!node.isConnected || !node.matches(modal)) dropModal(node);
    if (reduced() || document.hidden) return;
    const scanned = new Set<HTMLElement>();
    for (const { target, addedNodes } of records) {
        if (!(target instanceof HTMLElement) || !addedNodes.length) continue;
        // Already-managed profile tab switches / message churn never restart the shell animation.
        const ancestor = target.closest<HTMLElement>(".root_ZhNJfE, [data-popout-animating]");
        if (ancestor && (modals.has(ancestor) || popouts.has(ancestor))) continue;
        for (const added of addedNodes) if (added instanceof HTMLElement && !added.inert) inspect(added, scanned);
    }
}

function resetVisuals() {
    if (stylesheet) stylesheet.media = reduced() ? "not all" : "";
    if (reduced()) {
        for (const node of popouts) removePopout(node);
        for (const node of modals.keys()) dropModal(node);
    } else for (const node of document.querySelectorAll<HTMLElement>(modal)) watchModal(node);
}

export function startProfilePopoutMotion() {
    if (tree || !document.body || !document.head) return;
    pref = matchMedia("(prefers-reduced-motion: reduce)");
    stylesheet = document.createElement("style");
    stylesheet.textContent = css();
    document.head.append(stylesheet);
    for (const node of document.querySelectorAll<HTMLElement>(popout)) seenPopouts.add(node);
    resetVisuals();
    pref.addEventListener("change", resetVisuals);
    AccessibilityStore?.addChangeListener(resetVisuals);
    tree = new MutationObserver(mutations);
    tree.observe(document.body, { childList: true, subtree: true });
}

export function stopProfilePopoutMotion() {
    tree?.disconnect();
    tree = undefined;
    pref?.removeEventListener("change", resetVisuals);
    pref = undefined;
    AccessibilityStore?.removeChangeListener(resetVisuals);
    for (const node of popouts) removePopout(node);
    for (const node of modals.keys()) dropModal(node);
    seenPopouts = new WeakSet();
    stylesheet?.remove();
    stylesheet = undefined;
}
