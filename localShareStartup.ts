import { FluxDispatcher } from "@webpack/common";

// Discord dispatches STREAM_START for the local broadcast, STREAM_WATCH for a viewer.
// Never inspect the action payload (capture sources, application names, thumbnails).
const listeners = new Set<() => void>();
let timer: number | undefined;
export const isLocalShareStarting = () => timer !== undefined;

function notify() {
    for (const listener of listeners) {
        try { listener(); } catch { /* One independent cosmetic feature cannot block capture. */ }
    }
}

function onStart() {
    if (timer !== undefined || !listeners.size) return;
    timer = window.setTimeout(() => { timer = undefined; notify(); }, 1200);
    notify();
}

export function listenForLocalShareStart(listener: () => void) {
    if (!listeners.size) FluxDispatcher?.subscribe("STREAM_START", onStart);
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        FluxDispatcher?.unsubscribe("STREAM_START", onStart);
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
    };
}
