import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

const call = ".callContainer_hbKzX7";
const grid = ".videoGrid_QKgWuD";
const cardSelector = ".root_vXFZs9.tile_JPP66i[data-call-tile]";
const close = ".closeButtonContainer_vXFZs9";
const svgNamespace = "http://www.w3.org/2000/svg";
const svgTags = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polygon", "polyline"]);
const shapeAttributes = ["viewBox", "preserveAspectRatio", "transform", "d", "cx", "cy", "r", "rx", "ry", "x", "y",
    "x1", "x2", "y1", "y2", "width", "height", "points", "fill-rule", "clip-rule", "stroke-width", "stroke-linecap", "stroke-linejoin",
    "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit", "fill-opacity", "stroke-opacity"] as const;

type Shot = { ghost: HTMLElement; paint: (() => void)[]; };
let watching: { observer: MutationObserver; timer: number; card: HTMLElement; root: HTMLElement; } | undefined;
let fading: { ghost: HTMLElement; animation: Animation; root: HTMLElement; } | undefined;
let osMotion: MediaQueryList | undefined;

function reduced() {
    return osMotion?.matches === true || AccessibilityStore?.useReducedMotion === true;
}

function stopWatching() {
    if (!watching) return;
    watching.observer.disconnect();
    window.clearTimeout(watching.timer);
    watching = undefined;
}

function cancel() {
    stopWatching();
    if (!fading) return;
    const { ghost, animation } = fading;
    fading = undefined;
    animation.cancel();
    ghost.remove();
}

function noResources(value: string) {
    return !/(?:url|[\w-]*image[\w-]*|element|paint|var|attr)\s*\(/i.test(value);
}

function safeBackground(value: string) {
    if (value === "none") return true;
    if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i.test(value) || !noResources(value)) return false;
    return [...value.matchAll(/([\w-]+)\s*\(/g)].every(([, name]) =>
        /^(?:(?:repeating-)?(?:linear|radial|conic)-gradient|rgb(?:a)?|hsl(?:a)?|hwb|lab|lch|oklab|oklch|color|color-mix|calc|min|max|clamp)$/i.test(name)
    );
}

function place(element: HTMLElement | SVGElement, rect: DOMRect, container: DOMRect) {
    Object.assign(element.style, {
        position: "absolute", left: (rect.left - container.left) + "px", top: (rect.top - container.top) + "px",
        width: rect.width + "px", height: rect.height + "px", boxSizing: "border-box"
    });
}

function visible(rect: DOMRect, frame: DOMRect) {
    return rect.width >= 1 && rect.height >= 1 && rect.right > frame.left && rect.left < frame.right
        && rect.bottom > frame.top && rect.top < frame.bottom;
}

function loadStaticShape(original: SVGElement, budget: { left: number; }): SVGElement | undefined {
    if (!svgTags.has(original.localName) || budget.left-- <= 0) return;
    const svg = document.createElementNS(svgNamespace, original.localName);
    for (const name of shapeAttributes) {
        const value = original.getAttribute(name);
        if (value !== null && value.length < 32768 && noResources(value)) svg.setAttribute(name, value);
    }
    const css = window.getComputedStyle(original);
    for (const property of ["color", "fill", "stroke", "opacity"] as const) {
        if (noResources(css[property])) svg.style[property] = css[property];
    }
    for (const child of original.children) {
        if (!(child instanceof SVGElement)) continue;
        const copy = loadStaticShape(child, budget);
        if (copy) svg.append(copy);
    }
    return svg;
}

function staticArtwork(original: HTMLImageElement, rect: DOMRect, css: CSSStyleDeclaration, frame: DOMRect, shot: Shot) {
    if (!original.complete || !original.naturalWidth || !original.naturalHeight) return;
    const canvas = document.createElement("canvas");
    place(canvas, rect, frame);
    canvas.style.borderRadius = css.borderRadius;
    const scale = Math.min(1, 420 / Math.max(rect.width, rect.height));
    const fit = css.objectFit;
    canvas.width = Math.max(1, Math.round(rect.width * scale));
    canvas.height = Math.max(1, Math.round(rect.height * scale));
    shot.ghost.append(canvas);
    shot.paint.push(() => {
        // Paint only the already-decoded static image into this ephemeral layer.
        // Never reassign its URL, read pixels back, or copy a media-player surface.
        const ctx = canvas.getContext("2d");
        if (!ctx || !original.complete || !original.naturalWidth || !original.naturalHeight) return;
        try {
            const w = canvas.width, h = canvas.height;
            if (fit === "cover" || fit === "contain" || fit === "scale-down" || fit === "none") {
                const x = w / original.naturalWidth, y = h / original.naturalHeight;
                const m = fit === "cover" ? Math.max(x, y) : fit === "none" ? scale : Math.min(x, y, fit === "scale-down" ? scale : Infinity);
                const dw = original.naturalWidth * m, dh = original.naturalHeight * m;
                ctx.drawImage(original, (w - dw) / 2, (h - dh) / 2, dw, dh);
            } else ctx.drawImage(original, 0, 0, w, h);
        } catch { }
    });
}

function captureCard(card: HTMLElement, root: HTMLElement, lane: HTMLElement): Shot | undefined {
    const frame = card.getBoundingClientRect();
    const host = root.getBoundingClientRect();
    const viewport = lane.getBoundingClientRect();
    if (!visible(frame, host) || !visible(frame, viewport) || frame.width < 8 || frame.height < 8) return;
    const clipping = [
        Math.max(0, host.top - frame.top, viewport.top - frame.top),
        Math.max(0, frame.right - host.right, frame.right - viewport.right),
        Math.max(0, frame.bottom - host.bottom, frame.bottom - viewport.bottom),
        Math.max(0, host.left - frame.left, viewport.left - frame.left)
    ];
    const css = window.getComputedStyle(card);
    const ghost = document.createElement("div");
    const shot: Shot = { ghost, paint: [] };
    ghost.className = "vc-glide-activities-close";
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    Object.assign(ghost.style, {
        position: "fixed", left: frame.left + "px", top: frame.top + "px", width: frame.width + "px", height: frame.height + "px",
        zIndex: "1", pointerEvents: "none", overflow: "hidden", boxSizing: "border-box",
        clipPath: "inset(" + clipping.map(it => it + "px").join(" ") + ")",
        backgroundColor: css.backgroundColor, backgroundImage: safeBackground(css.backgroundImage) ? css.backgroundImage : "none",
        border: css.border, borderRadius: css.borderRadius
    });

    for (const child of [...card.querySelectorAll<HTMLElement>("button, [role='button']")].slice(0, 12)) {
        const rect = child.getBoundingClientRect();
        if (!visible(rect, frame)) continue;
        const style = window.getComputedStyle(child);
        if (style.visibility !== "visible" || Number(style.opacity) === 0 || style.backgroundColor === "rgba(0, 0, 0, 0)") continue;
        const shape = document.createElement("span");
        place(shape, rect, frame);
        shape.style.backgroundColor = style.backgroundColor;
        shape.style.borderRadius = style.borderRadius;
        ghost.append(shape);
    }
    for (const artwork of [...card.querySelectorAll("img, svg")].slice(0, 12)) {
        const rect = artwork.getBoundingClientRect();
        if (!visible(rect, frame)) continue;
        const style = window.getComputedStyle(artwork);
        if (style.visibility !== "visible" || Number(style.opacity) === 0) continue;
        if (artwork instanceof HTMLImageElement) staticArtwork(artwork, rect, style, frame, shot);
        else if (artwork instanceof SVGElement) {
            const shape = loadStaticShape(artwork, { left: 48 });
            if (!shape?.children.length) continue;
            place(shape, rect, frame);
            ghost.append(shape);
        }
    }

    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let i = 0, node: Node | null; i < 80 && (node = walker.nextNode()); i++) {
        const value = node.textContent?.trim().slice(0, 160);
        const parent = node.parentElement;
        if (!value || !parent || parent.closest("svg, script, style, [aria-hidden='true']")) continue;
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        if (!visible(rect, frame)) continue;
        const style = window.getComputedStyle(parent);
        if (style.visibility !== "visible" || Number(style.opacity) === 0) continue;
        const label = document.createElement("span");
        label.textContent = value;
        place(label, rect, frame);
        Object.assign(label.style, {
            fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
            lineHeight: rect.height + "px", letterSpacing: style.letterSpacing, whiteSpace: "nowrap",
            color: style.color
        });
        ghost.append(label);
    }
    return shot;
}

function onClose(event: MouseEvent | KeyboardEvent) {
    if (reduced() || event.defaultPrevented || !(event.target instanceof Element)) return;
    if ("button" in event ? event.button !== 0 : event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
    const button = event.target.closest(close);
    const card = button?.closest<HTMLElement>(cardSelector);
    const lane = card?.closest<HTMLElement>(grid);
    const root = lane?.closest<HTMLElement>(call);
    if (!card || !lane || !root) {
        if ((watching?.root ?? fading?.root)?.contains(event.target)) cancel();
        return;
    }
    if (watching?.card === card) return;
    cancel();
    const shot = captureCard(card, root, lane);
    if (!shot) return;
    const observer = new MutationObserver(() => {
        if (!watching || watching.observer !== observer || card.isConnected) return;
        stopWatching();
        if (!root.isConnected || reduced()) return;
        for (const draw of shot.paint) draw();
        root.append(shot.ghost);
        try {
            const animation = shot.ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: getMotionDuration(155), easing: "ease-out" });
            fading = { ghost: shot.ghost, animation, root };
            const done = () => {
                if (fading?.animation === animation) fading = undefined;
                shot.ghost.remove();
            };
            void animation.finished.then(done, done);
        } catch { shot.ghost.remove(); }
    });
    observer.observe(root, { subtree: true, childList: true });
    watching = { observer, card, root, timer: window.setTimeout(stopWatching, 220) };
}

function checkMotionPreference() {
    if (reduced()) cancel();
}

export function startActivityMotion() {
    if (osMotion) return;
    osMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    osMotion.addEventListener("change", checkMotionPreference);
    AccessibilityStore?.addChangeListener(checkMotionPreference);
    document.addEventListener("click", onClose, true);
    document.addEventListener("keydown", onClose, true);
    document.addEventListener("scroll", cancel, { capture: true, passive: true });
    window.addEventListener("resize", cancel);
}

export function stopActivityMotion() {
    osMotion?.removeEventListener("change", checkMotionPreference);
    osMotion = undefined;
    AccessibilityStore?.removeChangeListener(checkMotionPreference);
    document.removeEventListener("click", onClose, true);
    document.removeEventListener("keydown", onClose, true);
    document.removeEventListener("scroll", cancel, true);
    window.removeEventListener("resize", cancel);
    cancel();
}
