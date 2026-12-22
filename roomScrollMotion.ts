import { findStore } from "@webpack";
import { AccessibilityStore, ChannelSectionStore, FluxDispatcher, SelectedChannelStore, SelectedGuildStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

const guildList = "#channels";
const privateList = ".privateChannels_u88IQl";
const privateRows = '[data-list-id="private-channels"],[data-list-item-id^="private-channels___"],a[href^="/channels/@me/"]';
const messageList = ".messagesWrapper_8AE1Qq .scroller_8AE1Qq, .messagesWrapper_UU236g .scroller_UU236g";
const containers = guildList + "," + privateList + ",.messagesWrapper_8AE1Qq,.messagesWrapper_UU236g,.scroller_8AE1Qq,.scroller_UU236g";
const controls = "input,textarea,select,video,canvas,iframe,audio,object,embed,[role='textbox'],[role='slider'],[data-attachment-id]";
const snap = 0.8;
type Kind = "list" | "messages";
type Scroll = { root: HTMLElement; from: number; to: number; expected: number; began: number; duration: number; max: number; };

let active = false;
let media: MediaQueryList | undefined;
let animation: Scroll | undefined;
let frame: number | undefined;
let bindFrame: number | undefined;
let mount: MutationObserver | undefined;
let app: HTMLElement | null = null;
let route = "";
let privatePending = false;
const bound = new Map<HTMLElement, Kind>();

function reduced() {
    return media?.matches === true || AccessibilityStore?.useReducedMotion === true
        || document.documentElement.classList.contains("reduce-motion");
}

function stopScroll() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    animation = undefined;
}

function maximum(root: HTMLElement) {
    return Math.max(0, root.scrollHeight - root.clientHeight);
}

function tick(now: number) {
    frame = undefined;
    const run = animation;
    if (!active || !run || reduced() || !run.root.isConnected || Math.abs(run.root.scrollTop - run.expected) > 1.5
        || Math.abs(maximum(run.root) - run.max) > 2) { stopScroll(); return; }
    const p = Math.min(1, Math.max(0, (now - run.began) / run.duration));
    const left = (1 - p) ** 3;
    const remaining = (run.to - run.from) * left;
    run.root.scrollTo({ top: p === 1 || Math.abs(remaining) < snap ? run.to : run.to - remaining, behavior: "instant" });
    run.expected = run.root.scrollTop;
    if (p === 1 || Math.abs(run.expected - run.to) <= snap) {
        stopScroll();
        return;
    }
    frame = window.requestAnimationFrame(tick);
}

const dimensionEvent = "UPDATE_CHANNEL_LIST_DIMENSIONS";
const rtc = ".rtcConnectionStatusWrapper_4LJE6I, [class^='rtcConnectionStatusWrapper_'], [class*=' rtcConnectionStatusWrapper_']";
const mention = ".bar_t1P8Sn.mentionsBar_t1P8Sn[role='button'], [role='button']:is([class^='mentionsBar_'],[class*=' mentionsBar_'])";
const limit = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
type NativeList = {
    getScrollerNode(): HTMLElement | null;
    getScrollPosition(section: number, row: number): [number, number];
    scrollTo(args: { to: number; animate: boolean; }): void;
};
type ListOwner = {
    _list?: NativeList;
    getSectionRowsFromChannel(id: string): { section: number; row: number; threadOffset?: number; }[];
};
type UnreadBars = { getUnreadStateForGuildId(id: string): { topBar?: { targetChannelId?: string; }; bottomBar?: { targetChannelId?: string; }; }; };
type Jump = {
    root: HTMLElement; rooms: HTMLElement; guild: string; from: number; control: HTMLElement;
    direction: -1 | 0 | 1; channel?: string; routeAtClick: string; at: number; hardEnd: number;
    expected: number; max: number; boxAt: number; signalAt?: number; layoutAt?: number; goal?: number; completed?: number;
    signal: boolean; nativeObserved?: boolean; nativeSpring?: boolean; springStopped?: boolean; nativeAt?: number;
    owner?: ListOwner; row?: HTMLElement; span?: [number, number]; painted?: boolean;
    motion?: { from: number; to: number; at: number; ms: number; };
    raf?: number; timer?: number; listening?: boolean;
};
type NativeScrollRequest = { guildId?: string; scrollTo?: string | null; };
let intent: Jump | undefined;
let unreadBars: UnreadBars | undefined;

function selectedGuild() {
    const path = /^\/channels\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1];
    const native = SelectedGuildStore?.getGuildId?.();
    return path && (!native || native === path) ? path : undefined;
}

function sameRoomList(j: Jump) {
    return j.rooms.isConnected && j.root.isConnected && j.root.contains(j.rooms) && selectedGuild() === j.guild;
}

function forgetIntent() {
    const j = intent;
    if (!j) return;
    intent = undefined;
    if (j.raf !== undefined) window.cancelAnimationFrame(j.raf);
    if (j.timer !== undefined) window.clearTimeout(j.timer);
    if (j.listening) FluxDispatcher?.unsubscribe(dimensionEvent, nativeIntent);
}

function interrupt() { forgetIntent(); stopScroll(); }

function manualWheel() { if (intent) interrupt(); }

function settleNative() {
    const j = intent;
    if (j?.motion && sameRoomList(j) && Math.abs(j.root.scrollTop - j.expected) < 2)
        j.root.scrollTo({ top: limit(j.motion.to, 0, maximum(j.root)), behavior: "instant" });
    interrupt();
}

function onMotionPreference() { if (reduced()) settleNative(); }

function nativeIntent(action: NativeScrollRequest) {
    const j = intent, channel = action.scrollTo;
    if (!j || typeof channel !== "string" || !/^\d+$/.test(channel)) return;
    if (j.guild !== action.guildId || j.channel && j.channel !== channel) { interrupt(); return; }
    j.signal = true; j.signalAt = performance.now(); j.channel = channel; j.boxAt = 0; wake(j);
}

// Only after a click on the native bar. Read its one already displayed jump
// target; never scan unread channels, notifications, or messages.
function mentionedChannel(guild: string, dir: number) {
    try {
        unreadBars ??= findStore("ChannelListUnreadsStore") as UnreadBars | undefined;
        const state = unreadBars?.getUnreadStateForGuildId(guild);
        const id = (dir < 0 ? state?.topBar : state?.bottomBar)?.targetChannelId;
        if (typeof id === "string" && /^\d+$/.test(id)) return id;
    } catch { }
}

// Discord's guild-channel component keeps the measured virtual list on _list.
// Read only the interval of the single target chosen by Discord, never list
// items, component props, messages or private row data. A different component
// or a different physical scroller must not be used, even on the same guild.
function nativeOwner(root: HTMLElement): ListOwner | undefined {
    type Fiber = { return?: Fiber; stateNode?: ListOwner; };
    const key = Object.keys(root).find(k => k.startsWith("__reactFiber$"));
    if (!key) return;
    let fiber: Fiber | undefined = (root as unknown as Record<string, Fiber>)[key];
    for (let i = 0; fiber && i < 50; i++, fiber = fiber.return) {
        const owner = fiber.stateNode;
        if (typeof owner?.getSectionRowsFromChannel === "function" && owner._list?.getScrollerNode?.() === root
            && typeof owner._list.getScrollPosition === "function") return owner;
    }
}

function measure(j: Jump, now: number, force = false) {
    if (!j.channel) return;
    if (!force && j.boxAt && now - j.boxAt < (j.motion ? 90 : 65)) return j.span;
    j.boxAt = now;
    let span: [number, number] | undefined;
    const sel = 'a[href="/channels/' + j.guild + "/" + j.channel + '"], [data-list-item-id="channels___' + j.channel + '"]';
    if (!j.row?.isConnected || !j.rooms.contains(j.row) || !j.row.matches(sel))
        j.row = j.rooms.querySelector<HTMLElement>(sel) ?? undefined;
    const { row } = j;
    if (row && !row.closest("[hidden],[aria-hidden='true']")) {
        const r = row.getBoundingClientRect(), box = j.root.getBoundingClientRect();
        // Prefer the actual native header over a voice-group container with
        // dozens of children. The virtual layout knows the individual header.
        if (r.height > 0 && r.height <= Math.min(j.root.clientHeight * .6, 116)) {
            const start = j.root.scrollTop + r.top - box.top - j.root.clientTop;
            span = [start, start + r.height];
        }
    }
    if (!span && j.owner) try {
        const api = j.owner._list;
        const item = api?.getScrollerNode() === j.root ? j.owner.getSectionRowsFromChannel(j.channel)?.[0] : undefined;
        if (api && item && item.threadOffset == null && Number.isInteger(item.section) && Number.isInteger(item.row)) {
            const [start, h] = api.getScrollPosition(item.section, item.row);
            if (Number.isFinite(start) && start >= 0 && Number.isFinite(h) && h > 0) span = [start, start + h];
        }
    } catch { /* No guessed row index after a client update. */ }
    if (span && j.span && Math.abs(span[0] - j.span[0]) > 2) j.layoutAt = now;
    j.span = span;
    return span;
}

function landing(j: Jump, base: number, span?: [number, number]) {
    if (!span) return base;
    // The real native jumpToChannel() calls scrollToIndex(..., true, 32);
    // channelListScrollTo for the connected voice room uses padding 8.
    const pad = Math.min(j.direction ? 32 : 8, j.root.clientHeight / 5);
    const top = Math.max(0, span[0] - pad), bottom = span[1] + pad - j.root.clientHeight;
    if (top < base - 1) return top;
    if (bottom > base + 1) return bottom;
    return base;
}

function write(j: Jump, pos: number) {
    const y = limit(pos, 0, maximum(j.root));
    if (Math.abs(j.root.scrollTop - y) > .45) j.root.scrollTo({ top: y, behavior: "instant" });
    j.expected = j.root.scrollTop;
}

function fly(j: Jump, from: number, goal: number, now: number) {
    const prior = j.motion, max = maximum(j.root);
    if (prior && Math.abs(prior.to - goal) <= 1) return;
    j.goal = Math.max(0, goal);
    const distance = Math.abs(limit(goal, 0, max) - from);
    if (distance < 1.5) { j.motion = undefined; j.completed ??= now; return; }
    // A height correction/repeated native commit should not keep restarting a
    // 1.2s Extra flight. Preserve its remaining budget when direction is stable.
    const full = getMotionDuration(limit(260 + 190 * Math.log1p(distance / Math.max(80, j.root.clientHeight)), 240, 805));
    const ms = prior && Math.sign(prior.to - from) === Math.sign(goal - from)
        ? limit(prior.at + prior.ms - now, getMotionDuration(120), full) : full;
    j.motion = { from, to: goal, at: now, ms }; j.completed = undefined;
}

// Process native writes before paint. For the actual mention bar Discord starts
// a JS spring without a Flux scrollTo event. Once its exact native target is
// known, take over only that spring's presentation via the same list's normal
// instant scroll method. No patch and no changed click/route/selection.
function observe(j: Jump, now: number) {
    const current = j.root.scrollTop, max = maximum(j.root);
    const delta = current - j.expected;
    if (max !== j.max) { j.max = max; j.boxAt = 0; j.layoutAt = now; }
    if (Math.abs(delta) < 1.25) return;
    const was = j.expected;
    const span = measure(j, now, true);
    const toward = j.direction === 0 || Math.sign(current - j.from) === j.direction;
    const rawLanding = landing(j, current, span);
    const atTarget = !!span && Math.abs(limit(rawLanding, 0, max) - current) <= 2;
    const nativeBurst = now - (j.nativeAt ?? j.at) < 165;
    const allowed = j.signal || j.direction && (j.channel || nativeBurst);
    const renewed = now - (j.signalAt ?? -Infinity) < 220 || now - (j.layoutAt ?? -Infinity) < 220;
    // A fresh user input is disarmed synchronously. A programmatic movement
    // away from an already settled target and unrelated to this click also wins.
    if (!allowed || (j.completed && !atTarget && !j.motion && !renewed && max > 0 && !j.nativeSpring)
        || !toward && !j.motion && !atTarget && !renewed) { forgetIntent(); return; }
    j.nativeObserved = true; j.nativeAt = now;
    if (j.direction && !j.springStopped && span && j.owner?._list?.getScrollerNode() === j.root) {
        try {
            const start = j.painted && Math.abs(delta) < j.root.clientHeight * .4 ? current : was;
            const goal = atTarget ? current : landing(j, j.from, span);
            j.owner._list.scrollTo({ to: start, animate: false });
            j.springStopped = true; j.expected = j.root.scrollTop;
            fly(j, j.expected, goal, now);
            return;
        } catch { /* Preserve native motion instead of competing with it. */ }
    }
    // Without a verified native list ref, leave a genuine gradual native
    // spring in control until settled. Never turn its first few pixels into
    // a fictitious destination. A large instant jump can be animated normally.
    if (!j.motion && !j.completed && j.direction && !j.springStopped
        && (j.nativeSpring || Math.abs(delta) < Math.max(20, j.root.clientHeight * .28) && !atTarget)) {
        j.nativeSpring = true; j.expected = current; if (atTarget) j.goal = current;
        return;
    }
    if (j.motion && Math.abs(delta) < 5 && !atTarget) {
        j.expected = current; return; // native scroll anchoring / rounding
    }
    if (j.completed && !j.motion && atTarget && (!renewed || Math.abs(delta) < 12)) {
        // A duplicate late commit at another valid offset is already correct.
        j.goal = current; j.expected = current; return;
    }
    const basis = j.motion?.to ?? j.goal ?? j.from;
    const goal = atTarget ? current : span ? landing(j, basis, span) : j.motion?.to ?? current;
    // On virtual extent shrink the browser clamps scrollTop. Keep the logical
    // target so it can still be reached once the measured extent grows again.
    const start = limit(was, 0, max);
    write(j, start);
    fly(j, start, goal, now);
}

function drive(j: Jump) {
    j.raf = undefined;
    if (intent !== j) return;
    if (!active || reduced() || !sameRoomList(j)) { forgetIntent(); return; }
    const now = performance.now();
    observe(j, now);
    if (intent !== j) return;
    const span = measure(j, now), { goal } = j;
    if (!j.motion && j.nativeSpring && now - (j.nativeAt ?? now) >= 120) {
        j.nativeSpring = false;
        if (span) fly(j, j.expected, landing(j, j.expected, span), now);
        j.completed ??= now;
    }
    if (!j.motion && !j.nativeSpring && j.channel && span && now - j.at > 95 && !j.completed) {
        // The native handler may have no route edge for an already selected room.
        // For a mention that never moved, only do this for a verified native target.
        if (j.signal || j.direction && j.owner) {
            if (j.direction && !j.springStopped && j.owner?._list?.getScrollerNode() === j.root) {
                try { j.owner._list.scrollTo({ to: j.expected, animate: false }); j.springStopped = true; } catch { }
            }
            fly(j, j.expected, landing(j, j.expected, span), now);
        }
    }
    if (goal != null && span && !j.nativeSpring) {
        const corrected = landing(j, goal, span);
        if (Math.abs(corrected - goal) > 1 || !j.motion && Math.abs(j.expected - limit(goal, 0, j.max)) > 2)
            fly(j, j.expected, corrected, now);
    }
    const run = j.motion;
    if (run) {
        const p = limit((now - run.at) / run.ms, 0, 1);
        write(j, p === 1 ? run.to : run.from + (run.to - run.from) * p * p * (3 - 2 * p));
        if (p === 1) { j.motion = undefined; j.completed = now; j.boxAt = 0; }
    }
    if (now >= j.hardEnd) {
        if (j.motion) write(j, landing(j, j.motion.to, measure(j, now, true)));
        forgetIntent(); return;
    }
    j.painted = true;
    // No idle frame loop. Keep a short bounded settling window so recycled
    // rows, duplicate Flux events and late spacer corrections can finish.
    if (j.motion || !j.completed && now - j.at < 950 || j.nativeSpring) wake(j);
    else j.timer = window.setTimeout(() => { j.timer = undefined; wake(j); }, 75);
}

function wake(j: Jump) {
    if (intent !== j || j.raf !== undefined) return;
    if (j.timer !== undefined) { window.clearTimeout(j.timer); j.timer = undefined; }
    j.raf = window.requestAnimationFrame(() => drive(j));
}

function nearGuildList(rooms: HTMLElement, wrap: Element) {
    if (rooms.closest("nav")?.contains(wrap)) return true;
    // The new top/bottom bars are siblings of renderList(), sometimes
    // outside that list's inner navigation landmark.
    for (let n = wrap.parentElement, i = 0; n && n !== app && i < 3; n = n.parentElement, i++)
        if (n.contains(rooms)) return true;
    return false;
}

function arm(e: MouseEvent | KeyboardEvent) {
    if (!active || reduced() || !e.isTrusted || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey
        || !(e.target instanceof Element) || e.target.closest("[role='dialog'],[data-popout-root],[aria-hidden='true']")) return;
    if ("button" in e ? e.button !== 0 : e.repeat || !["Enter", " "].includes(e.key)) return;
    const { target } = e;
    const bar = target.closest<HTMLElement>(mention), link = target.closest<HTMLAnchorElement>("a[href^='/channels/']");
    if (!bar && (!link || !link.closest(rtc))) return;
    const guild = selectedGuild(), rooms = app?.querySelector<HTMLElement>(guildList);
    const root = rooms && getGuildRoomViewport(rooms);
    if (!guild || !rooms || !root?.clientHeight || maximum(root) <= 2 || !root.getClientRects().length) return;
    let channel: string | undefined, direction: Jump["direction"] = 0;
    if (bar) {
        const wrap = bar.closest(".container_t1P8Sn.top_t1P8Sn,.container_t1P8Sn.bottom_t1P8Sn,[class^='container_'][class*=' top_'],[class^='container_'][class*=' bottom_']");
        if (!wrap || !nearGuildList(rooms, wrap)) return;
        direction = [...wrap.classList].some(k => k.startsWith("top_")) ? -1 : 1;
        channel = mentionedChannel(guild, direction);
    } else {
        const match = /^\/channels\/(\d+)\/(\d+)\/?$/.exec(link!.getAttribute("href") ?? "");
        if (!match || match[1] !== guild || match[2] !== SelectedChannelStore?.getVoiceChannelId?.()) return;
        channel = match[2];
    }
    const control = bar ?? link!;
    if (intent?.control === control && intent.root === root && !intent.nativeObserved && performance.now() - intent.at < 100) return;
    interrupt();
    const now = performance.now();
    const j: Jump = { root, rooms, guild, from: root.scrollTop, expected: root.scrollTop, max: maximum(root), at: now,
        hardEnd: now + Math.max(2200, getMotionDuration(1900) + 360), boxAt: 0, control, direction, channel,
        routeAtClick: location.pathname, signal: false, owner: nativeOwner(root) };
    intent = j;
    if (FluxDispatcher) { FluxDispatcher.subscribe(dimensionEvent, nativeIntent); j.listening = true; }
    wake(j);
}

function onKey(e: KeyboardEvent) { interrupt(); arm(e); }

function physicalWheel(event: WheelEvent, legacy: number | undefined, viewport: number) {
    const { deltaMode, deltaX, deltaY } = event;
    if (!Number.isFinite(deltaY) || !deltaY || deltaX || event.deltaZ) return;
    if (deltaMode === WheelEvent.DOM_DELTA_LINE && Number.isInteger(deltaY) && Math.abs(deltaY) <= 24) {
        return deltaY * 32;
    }
    if (deltaMode !== WheelEvent.DOM_DELTA_PIXEL || !Number.isInteger(deltaY)) return;
    const delta = Math.abs(deltaY);
    const notch = !!legacy && Number.isInteger(legacy) && Math.sign(legacy) === -Math.sign(deltaY) && legacy % 120 === 0;
    const standardPixels = delta % 100 === 0 || delta % 120 === 0;
    // The usual pixel detents also work on Chromium builds that omit the legacy field.
    // Fractional, small, diagonal or otherwise ambiguous precision input remains native.
    if (delta < 60 || delta > 600 || !standardPixels && !notch || legacy && !notch) return;
    return Math.min(viewport, delta) * Math.sign(deltaY);
}

function nativeScrollStyle(element: HTMLElement) {
    return /^(auto|scroll|overlay)$/.test(window.getComputedStyle(element).overflowY);
}

function requiresNativeTarget(path: EventTarget[], root: HTMLElement) {
    for (const element of path) {
        if (element === root) return false;
        if (!(element instanceof HTMLElement)) continue;
        if (element.isContentEditable || element.matches(controls)) return true;
        if (element.scrollHeight > element.clientHeight + 1 && nativeScrollStyle(element)) return true;
    }
    return true;
}

function onWheel(event: WheelEvent) {
    const device = event as WheelEvent & { wheelDeltaY?: number; sourceCapabilities?: { firesTouchEvents?: boolean; }; };
    if (!active || reduced() || !event.isTrusted || !event.cancelable || event.defaultPrevented || event.buttons
        || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || device.sourceCapabilities?.firesTouchEvents) {
        stopScroll();
        return;
    }
    const root = event.currentTarget;
    if (!(root instanceof HTMLElement) || !root.clientHeight) return;
    const kind = bound.get(root);
    if (!kind || root.closest("[aria-hidden='true'], [data-popout-root], [role='dialog']")) return;

    const amount = physicalWheel(event, device.wheelDeltaY, root.clientHeight);
    if (!amount || requiresNativeTarget(event.composedPath(), root)) {
        stopScroll();
        return;
    }

    const current = root.scrollTop;
    const max = maximum(root);
    const remaining = amount > 0 ? max - current : current;
    // Let Discord handle still-pinned bottom and the native history/pagination edges.
    const edge = kind === "messages" ? 36 : 3;
    if (remaining <= edge || max <= edge || kind === "messages" && remaining - Math.abs(amount) <= edge) {
        stopScroll();
        return;
    }

    const prior = animation;
    const same = prior?.root === root && Math.abs(prior.expected - current) <= 1.5 && Math.abs(prior.max - max) <= 2
        && Math.sign(prior.to - current) === Math.sign(amount);
    const desired = (same ? prior.to : current) + amount;
    if (kind === "messages" && (desired <= edge || desired >= max - edge)) {
        stopScroll();
        return;
    }
    const horizon = root.clientHeight * 0.8;
    const target = Math.min(max, Math.max(0, Math.min(current + horizon, Math.max(current - horizon, desired))));
    if (Math.abs(target - current) < 1) return;
    event.preventDefault();
    animation = {
        root, from: current, to: target, expected: current, began: performance.now(), max,
        duration: getMotionDuration(Math.min(338, 205 + Math.abs(target - current) * 0.42))
    };
    if (frame === undefined) frame = window.requestAnimationFrame(tick);
}

function onOutsideScroll(event: Event) {
    if (intent && event.target === intent.root) {
        const j = intent;
        // Native scroll events also fire for every write() in our own RAF. The driver
        // already checks virtual extent and target geometry before painting the next frame.
        if (j.raf !== undefined && Math.abs(j.root.scrollTop - j.expected) < 1.25) return;
        if (sameRoomList(j) && !reduced()) { observe(j, performance.now()); wake(j); }
        else forgetIntent();
    }
    if (animation && event.target === animation.root && Math.abs(animation.root.scrollTop - animation.expected) > 1.5) stopScroll();
}

function listScroller(anchor: HTMLElement, scope: HTMLElement) {
    for (let node: HTMLElement | null = anchor; node && scope.contains(node); node = node.parentElement) {
        if (nativeScrollStyle(node)) return node;
    }
}

export function getGuildRoomViewport(rooms: HTMLElement) {
    return listScroller(rooms, rooms.closest("nav") ?? rooms);
}

function collect() {
    privatePending = false;
    if (!app || !active) return new Map<HTMLElement, Kind>();
    const next = new Map<HTMLElement, Kind>();
    const rooms = app.querySelector<HTMLElement>(guildList);
    if (rooms) {
        const scroller = getGuildRoomViewport(rooms);
        if (scroller) next.set(scroller, "list");
    }
    for (const nav of app.querySelectorAll<HTMLElement>(privateList)) {
        const identity = nav.querySelector<HTMLElement>(privateRows);
        const scroller = identity && listScroller(identity, nav);
        if (scroller) next.set(scroller, "list");
        else privatePending = true;
    }
    for (const chunk of app.querySelectorAll<HTMLElement>(messageList)) {
        if (nativeScrollStyle(chunk)) next.set(chunk, "messages");
    }
    return next;
}

function syncScrollers() {
    const next = collect();
    for (const node of bound.keys()) {
        if (next.has(node)) continue;
        if (animation?.root === node || intent?.root === node) interrupt();
        node.removeEventListener("wheel", onWheel);
        node.removeEventListener("scroll", onOutsideScroll);
        bound.delete(node);
    }
    for (const [node, kind] of next) {
        if (!bound.has(node)) {
            node.addEventListener("wheel", onWheel, { passive: false });
            node.addEventListener("scroll", onOutsideScroll, { passive: true });
        }
        bound.set(node, kind);
    }
}

function scheduleBind() {
    if (bindFrame !== undefined || !active) return;
    bindFrame = window.requestAnimationFrame(() => {
        bindFrame = undefined;
        syncScrollers();
    });
}

function onRoute() {
    const channel = SelectedChannelStore?.getCurrentlySelectedChannelId?.() ?? SelectedChannelStore?.getChannelId?.();
    const sidebar = channel && ChannelSectionStore?.getCurrentSidebarChannelId?.(channel);
    const next = (SelectedGuildStore?.getGuildId() ?? "") + "/" + (channel ?? "") + "/" + (sidebar ?? "");
    if (next === route) return;
    route = next;
    const j = intent;
    if (!j || !sameRoomList(j)) interrupt();
    else if (!j.direction && j.channel && channel !== j.channel && location.pathname !== j.routeAtClick) interrupt();
    scheduleBind();
}

export function startRoomScrollMotion() {
    if (active) return;
    active = true;
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    media.addEventListener("change", onMotionPreference);
    AccessibilityStore?.addChangeListener(onMotionPreference);
    SelectedGuildStore?.addChangeListener(onRoute);
    SelectedChannelStore?.addChangeListener(onRoute);
    ChannelSectionStore?.addChangeListener(onRoute);
    app = document.getElementById("app-mount");
    syncScrollers();
    onRoute();
    if (app) {
        mount = new MutationObserver(records => {
            if (bindFrame !== undefined) return;
            for (const root of bound.keys()) if (!root.isConnected) { scheduleBind(); return; }
            for (const record of records) {
                const { target } = record;
                if (privatePending && target instanceof Element && target.closest(privateList)) { scheduleBind(); return; }
                // Guild rows/participants, DM rows and virtual messages are leaf scroll surfaces.
                // New independent viewports mount beside them, never inside their content.
                // A detached/replaced viewport was handled above, before this cheap containment test.
                let inside = false;
                for (const root of bound.keys()) if (root.contains(target)) { inside = true; break; }
                if (inside) continue;
                for (const node of record.addedNodes) if (node instanceof Element
                    && (node.matches(containers) || node.firstElementChild && node.querySelector(containers))) {
                    scheduleBind(); return;
                }
            }
        });
        mount.observe(app, { childList: true, subtree: true });
    }
    document.addEventListener("click", arm, true);
    document.addEventListener("wheel", manualWheel, { capture: true, passive: true });
    document.addEventListener("pointerdown", interrupt, { capture: true, passive: true });
    document.addEventListener("touchstart", interrupt, { capture: true, passive: true });
    document.addEventListener("dragstart", interrupt, true);
    document.addEventListener("keydown", onKey, true);
}

export function stopRoomScrollMotion() {
    if (!active) return;
    active = false;
    settleNative();
    if (bindFrame !== undefined) window.cancelAnimationFrame(bindFrame);
    bindFrame = undefined;
    mount?.disconnect();
    mount = undefined;
    app = null;
    route = "";
    syncScrollers();
    document.removeEventListener("click", arm, true);
    document.removeEventListener("wheel", manualWheel, true);
    document.removeEventListener("pointerdown", interrupt, true);
    document.removeEventListener("touchstart", interrupt, true);
    document.removeEventListener("dragstart", interrupt, true);
    document.removeEventListener("keydown", onKey, true);
    ChannelSectionStore?.removeChangeListener(onRoute);
    SelectedChannelStore?.removeChangeListener(onRoute);
    SelectedGuildStore?.removeChangeListener(onRoute);
    AccessibilityStore?.removeChangeListener(onMotionPreference);
    media?.removeEventListener("change", onMotionPreference);
    media = undefined;
}
