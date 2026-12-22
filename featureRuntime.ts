import { startActivityMotion, stopActivityMotion } from "./activityMotion";
import { startCallControlsMotion, stopCallControlsMotion } from "./callControlsMotion";
import { startChannelCategoryMotion, stopChannelCategoryMotion } from "./channelCategoryMotion";
import { startComposerMotion, stopComposerMotion } from "./composerMotion";
import { startFullscreenMotion, stopFullscreenMotion } from "./fullscreenMotion";
import { type Feature,getGlideQuality, getGlideSpeed, getMotionDuration, isFeatureEnabled, subscribeGlideSettings } from "./glideSettings";
import { startGuildFolderMotion, stopGuildFolderMotion } from "./guildFolderMotion";
import { startImageViewerMotion, stopImageViewerMotion } from "./imageViewerMotion";
import { startInboxMotion, stopInboxMotion } from "./inboxMotion";
import { startMemberListMotion, stopMemberListMotion } from "./memberListMotion";
import { startMessageMotion, stopMessageMotion } from "./messageMotion";
import { start as startMotion, stop as stopMotion } from "./motion";
import { refreshMotionBudget, startMotionBudget, stopMotionBudget } from "./motionBudget";
import { startNavigationMotion, stopNavigationMotion } from "./navigationMotion";
import { startPopoverMotion, stopPopoverMotion } from "./popoverMotion";
import { startProfilePopoutMotion, stopProfilePopoutMotion } from "./profilePopoutMotion";
import { startProfileSidebarMotion, stopProfileSidebarMotion } from "./profileSidebarMotion";
import { startProfileTabsMotion, stopProfileTabsMotion } from "./profileTabsMotion";
import { startReactionMotion, stopReactionMotion } from "./reactionMotion";
import { startRoomScrollMotion, stopRoomScrollMotion } from "./roomScrollMotion";
import { startRoomTravelMotion, stopRoomTravelMotion } from "./roomTravelMotion";
import { startRoster, stopRoster } from "./roster";
import { startSearchMotion, stopSearchMotion } from "./searchMotion";
import { startSelectionMotion, stopSelectionMotion } from "./selectionMotion";
import { startSelfTransition, stopSelfTransition } from "./selfTransition";
import { startSideChatMotion, stopSideChatMotion } from "./sideChatMotion";
import { startVoiceChromeMotion, stopVoiceChromeMotion } from "./voiceChromeMotion";

// Keep one persisted switch for all floating panels. Each independent effect
// must be started, stopped and cleaned up even if another panel is unavailable.
const floatingPanels: readonly [() => void, () => void][] = [
    [startProfilePopoutMotion, stopProfilePopoutMotion],
    [startInboxMotion, stopInboxMotion],
    [startPopoverMotion, stopPopoverMotion],
    [startProfileTabsMotion, stopProfileTabsMotion]
];

function startFloatingPanels() {
    for (const [start, stop] of floatingPanels) {
        try { start(); }
        catch (error) {
            try { stop(); } catch { }
            console.error("[GlideMotion] Floating panel unavailable", error);
        }
    }
}

function stopFloatingPanels() {
    for (const [, stop] of [...floatingPanels].reverse()) {
        try { stop(); }
        catch (error) { console.error("[GlideMotion] Cannot stop floating panel", error); }
    }
}

const modules: readonly [Feature, () => void, () => void][] = [
    ["focus", startMotion, stopMotion],
    ["selfTransition", startSelfTransition, stopSelfTransition],
    ["roster", startRoster, stopRoster],
    ["roomTravel", startRoomTravelMotion, stopRoomTravelMotion],
    ["activity", startActivityMotion, stopActivityMotion],
    ["sideChat", startSideChatMotion, stopSideChatMotion],
    ["fullscreen", startFullscreenMotion, stopFullscreenMotion],
    ["scrolling", startRoomScrollMotion, stopRoomScrollMotion],
    ["navigation", startNavigationMotion, stopNavigationMotion],
    ["profile", startProfileSidebarMotion, stopProfileSidebarMotion],
    ["message", startMessageMotion, stopMessageMotion],
    ["members", startMemberListMotion, stopMemberListMotion],
    ["folders", startGuildFolderMotion, stopGuildFolderMotion],
    ["images", startImageViewerMotion, stopImageViewerMotion],
    ["categories", startChannelCategoryMotion, stopChannelCategoryMotion],
    ["composer", startComposerMotion, stopComposerMotion],
    ["popovers", startFloatingPanels, stopFloatingPanels],
    ["selection", startSelectionMotion, stopSelectionMotion],
    ["search", startSearchMotion, stopSearchMotion],
    ["reactions", startReactionMotion, stopReactionMotion],
    ["voiceChrome", startVoiceChromeMotion, stopVoiceChromeMotion],
    ["callControls", startCallControlsMotion, stopCallControlsMotion]
];
const running = new Set<Feature>();
let unsubscribe: (() => void) | undefined;
let lastSpeed: string | undefined;
let lastBlur: boolean | undefined;
let lastQuality: string | undefined;
let reconciling = false;
let started = false;

const cssVars = ["--glide-speaking-in", "--glide-speaking-out", "--glide-focus-duration"] as const;
const previousVars = new Map<string, { value: string; priority: string; }>();
const cssAttrs = ["data-glide-focus-off", "data-glide-speaking-off"] as const;

function applyAppearance() {
    const root = document.documentElement;
    root.toggleAttribute("data-glide-focus-off", !isFeatureEnabled("focus"));
    root.toggleAttribute("data-glide-speaking-off", !isFeatureEnabled("speaking"));
    // Soft is the default: preserve the already validated speaking ring and theme fallback.
    root.style.setProperty("--glide-speaking-in", getMotionDuration(175 / 1.2) + "ms");
    root.style.setProperty("--glide-speaking-out", getMotionDuration(300 / 1.2) + "ms");
    root.style.setProperty("--glide-focus-duration", getMotionDuration(340 / 1.2) + "ms");
}

function stopOne(feature: Feature, stop: () => void) {
    if (!running.delete(feature)) return;
    try {
        stop();
    } catch (error) {
        console.error("[GlideMotion] Cannot stop", feature, error);
    }
}

function stopEffects() {
    for (const [feature, , stop] of [...modules].reverse()) stopOne(feature, stop);
}

function reconcileEffects() {
    if (!started || reconciling) return;
    reconciling = true;
    try {
        const speed = getGlideSpeed();
        const blur = isFeatureEnabled("motionBlur");
        const quality = getGlideQuality();
        refreshMotionBudget();
        // Finish/cancel any current visual effects before a timing preset changes.
        // No real Discord navigation, transport or store changes occur.
        if (lastSpeed !== undefined && (lastSpeed !== speed || lastBlur !== blur || lastQuality !== quality)) stopEffects();
        lastSpeed = speed;
        lastBlur = blur;
        lastQuality = quality;
        applyAppearance();

        for (const [feature, , stop] of [...modules].reverse()) {
            if (!isFeatureEnabled(feature)) stopOne(feature, stop);
        }
        for (const [feature, start, stop] of modules) {
            if (!isFeatureEnabled(feature) || running.has(feature)) continue;
            try {
                start();
                running.add(feature);
            } catch (error) {
                try { stop(); } catch { }
                console.error("[GlideMotion] Cannot start", feature, error);
            }
        }
    } finally {
        reconciling = false;
    }
}

export function startGlideEffects() {
    if (started) return;
    started = true;
    const root = document.documentElement;
    for (const prop of cssVars) previousVars.set(prop, {
        value: root.style.getPropertyValue(prop),
        priority: root.style.getPropertyPriority(prop)
    });
    startMotionBudget();
    reconcileEffects();
    unsubscribe = subscribeGlideSettings(reconcileEffects);
}

export function stopGlideEffects() {
    if (!started) return;
    started = false;
    unsubscribe?.();
    unsubscribe = undefined;
    stopEffects();
    stopMotionBudget();
    const root = document.documentElement;
    for (const attr of cssAttrs) root.removeAttribute(attr);
    for (const [prop, { value, priority }] of previousVars) {
        if (value) root.style.setProperty(prop, value, priority);
        else root.style.removeProperty(prop);
    }
    previousVars.clear();
    lastSpeed = lastBlur = lastQuality = undefined;
}
