import { AccessibilityStore } from "@webpack/common";

import { getMotionDuration, subscribeGlideSettings } from "./glideSettings";

// Native 297468 / renderer 43ae9a32ae6ab9b3: the parent receives idle, not each button.
// Discord itself owns opacity, ±8px transform, hit testing, layout, idle timer and focus.
const root = "#app-mount .wrapper_hbKzX7.video_hbKzX7:not(.minimum_hbKzX7, .popout_hbKzX7, .poppedOut_hbKzX7)"
    + " .callContainer_hbKzX7 .root_rTsZa_:not(.callContainer_DwQMm_ *, [data-popout-root] *)";
const tray = " > .videoControls_rTsZa_ > ";
const nativeMotion = ".controlSection_rTsZa_:where(.full-motion *):not(:where(.reduce-motion *))";
const bottom = ".bottomControls_rTsZa_" + nativeMotion;
const top = ".topControls_rTsZa_" + nativeMotion;
const idle = ".idle_rTsZa_:not(:focus-within)";
const glideIn = "cubic-bezier(.18,.70,.23,1), cubic-bezier(.22,.62,.22,1)";
const glideOut = "cubic-bezier(.32,.08,.42,1), cubic-bezier(.30,.16,.50,1)";

let owned: HTMLStyleElement | undefined;
let unsubscribe: (() => void) | undefined;

function css() {
    if (AccessibilityStore?.useReducedMotion) return "";
    const timing = (transform: number, opacity: number, easing: string) =>
        "transition-duration:" + getMotionDuration(transform) + "ms," + getMotionDuration(opacity) + "ms;transition-timing-function:" + easing;
    // Keep the native gradients, participants rail and live video completely outside these selectors.
    // The native transition-property is transform, opacity. No forced visibility or layout changes.
    return "@media (prefers-reduced-motion:no-preference){\n"
        + root + tray + bottom + "{" + timing(310, 185, glideIn) + "}\n"
        + root + tray + top + "{" + timing(260, 165, glideIn) + "}\n"
        + root + idle + tray + bottom + "{" + timing(215, 165, glideOut) + "}\n"
        + root + idle + tray + top + "{" + timing(185, 140, glideOut) + "}\n"
        // A newly focused control must be legible immediately when tabbing into the hidden native bar.
        + "html.keyboard-mode " + root + ":focus-within" + tray + ":is(" + bottom + "," + top + "){transition-duration:0s,0s}\n}";
}

function refresh() {
    if (!owned) return;
    const next = css();
    if (owned.textContent !== next) owned.textContent = next;
}

export function startCallControlsMotion() {
    if (owned) return;
    owned = document.createElement("style");
    owned.dataset.glideCallControls = "";
    refresh();
    (document.head ?? document.documentElement).append(owned);
    AccessibilityStore?.addChangeListener(refresh);
    unsubscribe = subscribeGlideSettings(refresh);
}

export function stopCallControlsMotion() {
    unsubscribe?.();
    unsubscribe = undefined;
    AccessibilityStore?.removeChangeListener(refresh);
    owned?.remove();
    owned = undefined;
}
