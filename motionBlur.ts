import { AccessibilityStore } from "@webpack/common";

import { isFeatureEnabled } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

// Never filter a call tile, live surface, speaking indicator, or its ancestor.
// A canvas may be Discord's native video surface even when no <video> exists.
const mediaOrRing = [
    "video", "canvas", "iframe", "embed", "object",
    ".wrapper_rfWwnu", ".videoWrapper_7NOr2f", ".content_7NOr2f:has(video, canvas)",
    ".border_7NOr2f", ".border_NdapwK", ".voiceUser_YUoOxm .avatar_YUoOxm"
].join(",");
const blockedSurface = "[data-glide-tile],.videoGrid_QKgWuD,.participantsWrapperAnimated_FowdXv,.callContainer_hbKzX7";
const maxLayers = 3;
const maxArea = 26_000;
const leaseMs = 480;
type Trail = { x: number; y: number; };
type Lease = { el: WeakRef<HTMLElement>; at: number; area: number; track?: WeakRef<Animation>; };
const leases: Lease[] = [];
let lessMotion: MediaQueryList | undefined;

export function canRenderMotionBlur() {
    if (!isFeatureEnabled("motionBlur") || isGlideEconomy() || AccessibilityStore?.useReducedMotion === true) return false;
    lessMotion ??= window.matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)");
    if (lessMotion.matches || document.documentElement.matches(".reduce-motion, .reduced-motion, .enable-forced-colors")) return false;
    return activeArea(performance.now()) < maxArea && leases.length < maxLayers;
}

function safeDecoration(element: HTMLElement) {
    if (!element.isConnected || element.matches(blockedSurface) || element.closest(mediaOrRing) || element.querySelector(mediaOrRing)) return;
    const { offsetWidth: w, offsetHeight: h } = element;
    // Small native chrome only. Test dimensions before asking for computed filter.
    if (w < 4 || h < 4 || w > 180 || h > 96 || w * h > 9_600) return;
    if (window.getComputedStyle(element).filter !== "none") return;
    return { w, h };
}

function activeArea(now: number) {
    let used = 0;
    for (let i = leases.length - 1; i >= 0; i--) {
        const lease = leases[i];
        const node = lease.el.deref();
        const age = now - lease.at;
        if (!node?.isConnected || age >= leaseMs) { leases.splice(i, 1); continue; }
        // Callers install their returned frames in the same commit. On a
        // subsequent gesture, reclaim finished/cancelled or idle reservations.
        if (age >= 28) {
            const track = lease.track?.deref() ?? node.getAnimations().find(animation =>
                animation.effect instanceof KeyframeEffect && animation.effect.getKeyframes().some(k => k.filter && k.filter !== "none"));
            const progress = track?.effect?.getComputedTiming().progress;
            if (!track || track.playState === "idle" || track.playState === "finished" || (progress != null && progress >= .69)) {
                leases.splice(i, 1);
                continue;
            }
            lease.track ??= new WeakRef(track);
        }
        used += lease.area;
    }
    return used;
}

function claim(node: HTMLElement, area: number) {
    const now = performance.now();
    const used = activeArea(now);
    if (leases.length >= maxLayers || used + area > maxArea || leases.some(lease => lease.el.deref() === node)) return false;
    leases.push({ el: new WeakRef(node), at: now, area });
    return true;
}

/**
 * Small directional accent at the fastest phase of an existing movement.
 * 'trail' points toward the old position (old minus new, in screen coordinates).
 * Keep the original art sharp and trail a single soft silhouette behind it.
 * No layer duplication, keyframe-time geometry reads, timers, or pixel capture.
 */
export function motionBlurFrames(element: HTMLElement, distance: number, maxPx = 1.15, trail?: Trail): Keyframe[] | undefined {
    if (!Number.isFinite(distance) || distance < 28 || !Number.isFinite(maxPx) || maxPx <= 0 || !canRenderMotionBlur()) return;
    const amount = Math.min(1, (distance - 21) / 135);
    const strength = Math.min(1.15, maxPx) * amount;
    if (strength < .17) return;
    const box = safeDecoration(element);
    if (!box) return;
    const length = trail ? Math.hypot(trail.x, trail.y) : 0;
    const directed = Number.isFinite(length) && length >= 12;
    const reach = directed ? Math.min(8.5, Math.min(box.w, box.h) * .4, 2.4 + 5.2 * strength) : 0;
    const x = directed ? trail!.x * reach / length : 0;
    const y = directed ? trail!.y * reach / length : 0;
    const radius = Math.min(directed ? 1.65 : 1.4, strength * 1.48);
    // Estimate peak raster footprint with directional spread and device scale.
    // 3 leases at most, 26k padded device pixels total; blur is only decorative.
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const spread = Math.ceil(3 * radius);
    const area = Math.ceil((box.w + 2 * spread + Math.abs(x)) * (box.h + 2 * spread + Math.abs(y)) * dpr * dpr);
    if (!claim(element, area)) return;

    const alpha = Math.min(72, 32 + 37 * strength);
    const at = (offset: number, factor: number): Keyframe => {
        if (!factor) return { offset, filter: "none" };
        const softness = (radius * factor).toFixed(2);
        const filter = directed
            ? `drop-shadow(${(x * factor).toFixed(2)}px ${(y * factor).toFixed(2)}px ${softness}px color-mix(in srgb, currentColor ${Math.round(alpha * factor)}%, transparent))`
            : `blur(${softness}px)`;
        return { offset, filter };
    };
    return [at(0, 0), at(.12, .78), at(.28, 1), at(.47, .54), at(.69, 0), at(1, 0)];
}

/** Merge filter-only samples without redistributing the caller's geometry keyframes. */
export function withMotionBlur(element: HTMLElement, frames: Keyframe[], maxPx = 1.15, distance = 185, trail?: Trail): Keyframe[] {
    if (frames.length < 2 || frames.some(frame => frame.filter != null)) return frames;
    const offsets = frames.map(({ offset }) => offset);
    offsets[0] ??= 0;
    offsets[offsets.length - 1] ??= 1;
    let left = 0;
    for (let right = 0; right < offsets.length; right++) {
        const to = offsets[right];
        if (to == null) continue;
        const from = offsets[left]!;
        if (!Number.isFinite(to) || to < from || to < 0 || to > 1) return frames;
        for (let i = left + 1; i < right; i++) offsets[i] = from + (to - from) * (i - left) / (right - left);
        left = right;
    }
    const blur = motionBlurFrames(element, distance, maxPx, trail);
    return blur ? [
        ...frames.map((frame, i) => ({ ...frame, offset: offsets[i] })),
        ...blur
    ].sort((a, b) => a.offset! - b.offset!) : frames;
}
