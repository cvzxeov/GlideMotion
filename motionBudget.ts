import { getGlideQuality } from "./glideSettings";

const attribute = "data-glide-economy";
const probeGap = 2500;
const evidenceLifetime = 15000;
let active = false;
let quality: ReturnType<typeof getGlideQuality> = "auto";
let hardwareEconomy = false, adaptiveEconomy = false;
let previousAttribute: string | null = null;
let frame = 0, lastProbe = -Infinity, lastVote = -Infinity, badVotes = 0, goodVotes = 0;
let preference: MediaQueryList | undefined;

function limitedHardware() {
    const { hardwareConcurrency: cores } = navigator;
    const memory = (navigator as Navigator & { deviceMemory?: number; }).deviceMemory;
    return (cores > 0 && cores <= 4) || (typeof memory === "number" && memory > 0 && memory <= 4);
}

function economy() {
    return quality === "economy" || (quality === "auto" && (hardwareEconomy || adaptiveEconomy));
}

function paint() {
    document.documentElement.toggleAttribute(attribute, economy());
}

function forgetEvidence() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    lastVote = -Infinity;
    badVotes = goodVotes = 0;
}

function foreground() {
    return document.visibilityState === "visible" && document.hasFocus() && !preference?.matches
        && !document.documentElement.classList.contains("reduced-motion");
}

function vote(poor: boolean, healthy: boolean, time: number) {
    if (time - lastVote > evidenceLifetime) badVotes = goodVotes = 0;
    lastVote = time;
    badVotes = poor ? badVotes + 1 : 0;
    goodVotes = healthy ? goodVotes + 1 : 0;
    if ((!adaptiveEconomy && badVotes >= 2) || (adaptiveEconomy && goodVotes >= 3)) {
        adaptiveEconomy = !adaptiveEconomy;
        badVotes = goodVotes = 0;
        paint();
    }
}

function probe(start: number) {
    lastProbe = start;
    let previous: number | undefined, intervals = 0, slow = 0, smooth = 0;
    const tick = (time: number) => {
        frame = 0;
        if (!foreground()) return;
        // A debugger pause, suspension, or one exceptionally late frame is not evidence.
        if (time - start > 440) return;
        if (previous !== undefined) {
            const delta = time - previous;
            if (!(delta > 0) || delta > 170) return;
            intervals++;
            if (delta >= 48) slow++;
            if (delta <= 36) smooth++;
        }
        // A clean 30 Hz display is healthy; a single garbage-collection pause cannot downshift.
        if (intervals >= 6 || (intervals >= 3 && time - start >= 250)) {
            vote(slow >= 3 && slow * 2 >= intervals, slow === 0 && smooth >= intervals - 1, time);
            return;
        }
        previous = time;
        frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
}

/** Read at the beginning of a real effect, not on every animation frame. */
export function isGlideEconomy(): boolean {
    if (!active) {
        const mode = getGlideQuality();
        return mode === "economy" || (mode === "auto" && limitedHardware());
    }
    if (quality === "auto" && !hardwareEconomy && !frame) {
        const now = performance.now();
        if (now - lastProbe >= probeGap && foreground()) probe(now);
    }
    return economy();
}

export function refreshMotionBudget(): void {
    if (!active) return;
    const next = getGlideQuality();
    if (next !== quality) {
        forgetEvidence();
        adaptiveEconomy = false;
        lastProbe = -Infinity;
        quality = next;
    }
    paint();
}

export function startMotionBudget(): void {
    if (active) return;
    active = true;
    previousAttribute = document.documentElement.getAttribute(attribute);
    hardwareEconomy = limitedHardware();
    quality = getGlideQuality();
    preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    preference.addEventListener("change", forgetEvidence);
    document.addEventListener("visibilitychange", forgetEvidence);
    window.addEventListener("blur", forgetEvidence);
    paint();
}

export function stopMotionBudget(): void {
    if (!active) return;
    active = false;
    forgetEvidence();
    preference?.removeEventListener("change", forgetEvidence);
    preference = undefined;
    document.removeEventListener("visibilitychange", forgetEvidence);
    window.removeEventListener("blur", forgetEvidence);
    if (previousAttribute === null) document.documentElement.removeAttribute(attribute);
    else document.documentElement.setAttribute(attribute, previousAttribute);
    previousAttribute = null;
    hardwareEconomy = adaptiveEconomy = false;
    quality = "auto"; lastProbe = -Infinity;
}
