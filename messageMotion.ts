import { AccessibilityStore, ChannelSectionStore, FluxDispatcher, SelectedChannelStore, UserStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

// The native renderer gives each message its own list row, even in a group.
// Keep that row's layout (and the scroller's anchor measurements) untouched.
const rowClass = "li.messageListItem_SY_P2T";
const bodyClass = ".message_SY_P2T";
const groupStartClass = ".groupStart_SY_P2T";
const authorHeaderClass = ".header_2i8Bfm";
const authorAvatar = "img.avatar_2i8Bfm, img.avatarDecoration_2i8Bfm";
const viewportClass = ".messagesWrapper_8AE1Qq .scroller_8AE1Qq, .messagesWrapper_UU236g .scroller_UU236g";
const media = 'video, canvas, iframe, audio, object, embed, [data-attachment-id], [class^="attachment_"], [class*=" attachment_"], [class^="imageContainer_"], [class*=" imageContainer_"]';
const routeQuietMs = 220;
const pendingMs = 360;
const recentMs = 18_000;
const maxRecent = 240;
const maxOwnNonces = 80;
const maxPending = 40;
const maxActive = 8;
const maxPerFrame = 5;
const maxLayers = 24;

type Created = {
    channelId?: unknown;
    optimistic?: unknown;
    isPushNotification?: unknown;
    message?: { id?: unknown; channel_id?: unknown; nonce?: unknown; state?: unknown; author?: { id?: unknown; }; };
};
type Ticket = {
    channel: string;
    ids: string[];
    own: boolean;
    optimistic: boolean;
    since: number;
};
type Flying = { channel: string; row: HTMLElement; id: string; target: HTMLElement; };
type Part = { target: HTMLElement; role: "message" | "author" | "avatar"; };
type PlannedLayer = Part & { dy: number; alpha: number; };
type Planned = { ticket: Ticket; row: HTMLElement; layers: PlannedLayer[]; };
type Candidate = { ticket: Ticket; row: HTMLElement; messageId: string; viewport: HTMLElement; };

const waiting = new Set<Ticket>();
const recent = new Map<string, Ticket>();
const ownNonces = new Map<string, Ticket>();
const ownOptimistic = new Map<string, { since: number; hasNonce: boolean; }>();
const running = new Map<Animation, Flying>();
const quietUntil = new Map<string, number>();
let primary: string | undefined;
let sidebar: string | undefined;
let dispatcher: typeof FluxDispatcher | undefined;
let motion: MediaQueryList | undefined;
let observer: MutationObserver | undefined;
let frame: number | undefined;
let timeout: number | undefined;
let expiresAt = Infinity;
let scopes: HTMLElement[] = [];
let observerTargets: Node[] = [];
let scopesStale = true;

function validId(id: unknown): id is string {
    return typeof id === "string" && /^\d{17,20}$/.test(id);
}

function nonceOf(value: unknown) {
    if (typeof value !== "string" && (typeof value !== "number" || !Number.isSafeInteger(value))) return;
    const nonce = String(value);
    if (/^[\w-]{1,25}$/.test(nonce)) return nonce;
}

function reduced() {
    return motion?.matches === true || AccessibilityStore?.useReducedMotion === true;
}

function justCreated(id: string) {
    // Discord snowflakes carry creation time. Only use it to distinguish
    // a same-turn React commit from already-mounted history or a replay.
    const age = Date.now() - (Number(BigInt(id) >> 22n) + 1_420_070_400_000);
    return age >= -1000 && age <= 2500;
}

function rowId(channel: string, id: string) {
    return `chat-messages-${channel}-${id}`;
}

function inView(channel: string) {
    return channel === primary || channel === sidebar;
}

function remember(key: string, ticket: Ticket, entries = recent, limit = maxRecent) {
    entries.delete(key);
    entries.set(key, ticket);
    if (entries.size > limit) entries.delete(entries.keys().next().value!);
}

function known(key: string, now: number, entries = recent) {
    const ticket = entries.get(key);
    if (ticket && now - ticket.since <= recentMs) return ticket;
    if (ticket) entries.delete(key);
}

function cancel(animation: Animation) {
    running.delete(animation);
    animation.cancel();
}

function clearWatch() {
    observer?.disconnect();
    observer = undefined;
    observerTargets = [];
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    if (timeout !== undefined) window.clearTimeout(timeout);
    timeout = undefined;
    expiresAt = Infinity;
}

function clearWork() {
    waiting.clear();
    for (const animation of running.keys()) cancel(animation);
    clearWatch();
}

function syncRoute() {
    const selected = SelectedChannelStore?.getCurrentlySelectedChannelId() ?? SelectedChannelStore?.getChannelId();
    const nextPrimary = validId(selected) ? selected : undefined;
    const selectedSidebar = nextPrimary && ChannelSectionStore?.getCurrentSidebarChannelId(nextPrimary);
    const nextSidebar = validId(selectedSidebar) && selectedSidebar !== nextPrimary ? selectedSidebar : undefined;
    if (primary === nextPrimary && sidebar === nextSidebar) return;
    const now = performance.now();

    if (primary !== nextPrimary) {
        clearWork();
        quietUntil.clear();
        ownOptimistic.clear();
        if (nextPrimary) quietUntil.set(nextPrimary, now + routeQuietMs);
    } else if (sidebar) {
        quietUntil.delete(sidebar);
        ownOptimistic.delete(sidebar);
        for (const ticket of waiting) if (ticket.channel === sidebar) waiting.delete(ticket);
        for (const [animation, visual] of running) if (visual.channel === sidebar) cancel(animation);
    }

    primary = nextPrimary;
    sidebar = nextSidebar;
    scopesStale = true;
    if (sidebar) quietUntil.set(sidebar, now + routeQuietMs);
    if (!waiting.size && !running.size) clearWatch();
}

function scheduleFrame() {
    if (frame === undefined) frame = window.requestAnimationFrame(flush);
}

function sceneChanged(records: MutationRecord[]) {
    for (const record of records) {
        const target = record.target;
        if (!(target instanceof HTMLElement)) continue;
        if (record.type === "attributes") {
            if (target.matches(rowClass)) { scheduleFrame(); return; }
            continue;
        }
        // While a real arrival awaits React, only structural work in its
        // scroller is relevant. Portal/emoji/toolbar mutations are not.
        if (scopes.some(scope => scope.contains(target))) {
            if ([...record.addedNodes, ...record.removedNodes].some(n => n instanceof HTMLElement)) {
                scheduleFrame();
                return;
            }
        } else if (scopes.some(scope => !scope.isConnected)
            || [...record.addedNodes].some(n => n instanceof HTMLElement
                && (n.matches(viewportClass + "," + rowClass) || n.querySelector(viewportClass)))) {
            scopesStale = true;
            scheduleFrame();
            return;
        }
    }
}

function watch() {
    // Composited flights clean themselves up; don't keep observing the app
    // while no message is awaiting its native row.
    if (!waiting.size) return clearWatch();
    const expected = sidebar ? 2 : 1;
    if (scopesStale || scopes.some(scope => !scope.isConnected) || (!scopes.length && !observer)) {
        scopes = [...document.querySelectorAll<HTMLElement>(viewportClass)].slice(0, 4);
        scopesStale = false;
    }
    const fallback = scopes.length < expected;
    const mount = document.getElementById("app-mount") ?? document.body;
    const targets = fallback ? [mount] : scopes;
    if (!observer || targets.length !== observerTargets.length || targets.some((node, i) => node !== observerTargets[i])) {
        observer?.disconnect();
        observer ??= new MutationObserver(sceneChanged);
        observerTargets = targets;
        for (const target of targets) observer.observe(target, {
            subtree: true, childList: true, attributes: true, attributeFilter: ["id"]
        });
        if (!fallback) {
            const parents = new Set<Node>();
            for (const scope of scopes) for (let node = scope.parentElement; node; node = node.parentElement) {
                if (!targets.includes(node)) parents.add(node);
                if (node === mount) break;
            }
            for (const parent of parents) observer.observe(parent, { childList: true });
        }
    }
    // Set insertion order is timestamp order. Do not clear/recreate the same
    // expiry timer for every event in a 40-message batch.
    const first = waiting.values().next().value!.since + pendingMs;
    if (timeout !== undefined && expiresAt === first) return;
    if (timeout !== undefined) window.clearTimeout(timeout);
    expiresAt = first;
    timeout = window.setTimeout(() => {
        timeout = undefined;
        expiresAt = Infinity;
        scheduleFrame();
    }, Math.max(0, first - performance.now()));
}

function onCreate({ channelId, optimistic, isPushNotification, message }: Created) {
    if (!message || reduced() || isPushNotification === true) return;
    const { id, channel_id, author } = message;
    if (!validId(id) || !validId(author?.id)) return;
    const channel = channelId ?? channel_id;
    if (!validId(channel) || (validId(channel_id) && channel_id !== channel)) return;

    syncRoute();
    if (!inView(channel)) return;
    const now = performance.now();
    const own = author.id === UserStore?.getCurrentUser()?.id;
    const preview = optimistic === true || message.state === "SENDING";
    if (preview && !own) return;
    const idKey = `id:${channel}:${id}`;
    if (known(idKey, now)) return;
    const nonce = own ? nonceOf(message.nonce) : undefined;
    const nonceKey = nonce && `nonce:${channel}:${nonce}`;
    const earlier = nonceKey && known(nonceKey, now, ownNonces);

    if (earlier) {
        remember(idKey, earlier);
        if (!preview && earlier.optimistic && waiting.has(earlier) && earlier.ids.length < 2) {
            earlier.ids.unshift(id);
            scheduleFrame();
        }
        return;
    }

    // Some acknowledgements omit the nonce. Give the local optimistic row
    // priority; never replay an effect on an ambiguous final self message.
    const last = ownOptimistic.get(channel);
    if (own && !preview && last && now - last.since < 1800 && (!nonce || !last.hasNonce)) return;
    if (preview) ownOptimistic.set(channel, { since: now, hasNonce: !!nonce });

    const ticket: Ticket = { channel, ids: [id], own, optimistic: preview, since: now };
    remember(idKey, ticket);
    if (nonceKey) remember(nonceKey, ticket, ownNonces, maxOwnNonces);
    // Initial route mounts and past/replayed items remain native and visible.
    if (now < (quietUntil.get(channel) ?? 0)) return;
    if (document.getElementById(rowId(channel, id)) && !preview && !justCreated(id)) return;
    if (waiting.size >= maxPending) waiting.delete(waiting.values().next().value!);
    waiting.add(ticket);
    watch();
    scheduleFrame();
}

function safePart(target: HTMLElement) {
    return !target.matches(media) && !target.querySelector(media);
}

function partsOf(row: HTMLElement, messageId: string): Part[] | undefined {
    const body = row.querySelector<HTMLElement>(bodyClass);
    if (!body || body.closest(rowClass) !== row) return;
    const parts: Part[] = [];

    // Discord uses the group ID for the username span in compact mode too.
    // The row must both start a group and own that exact native author element.
    const name = body.matches(groupStartClass)
        ? body.querySelector<HTMLElement>(`[id="message-username-${messageId}"]`)
        : null;
    const header = name?.closest<HTMLElement>(authorHeaderClass);
    if (header && body.contains(header)) {
        const region = header.closest<HTMLElement>(".contents_2i8Bfm") ?? header.parentElement;
        const avatars = [...(region?.querySelectorAll<HTMLImageElement>(authorAvatar) ?? [])]
            .filter(avatar => avatar.closest(bodyClass) === body && safePart(avatar)).slice(0, 2);
        // The small compact avatar lives inside the header; select only its
        // username span in that case, so it isn't transformed/faded twice.
        const label = avatars.some(avatar => header.contains(avatar)) ? name : header;
        if (label && safePart(label)) parts.push({ target: label, role: "author" });
        for (const avatar of avatars) parts.push({ target: avatar, role: "avatar" });
    }

    // Work on this message's text separately. Keep media and attachment
    // geometry static, including in an attachment-only group start.
    const content = body.querySelector<HTMLElement>(`[id="message-content-${messageId}"]`);
    if (content && safePart(content)) parts.unshift({ target: content, role: "message" });
    else if (!parts.length && safePart(body)) parts.push({ target: body, role: "message" });
    return parts;
}

function readLayer(part: Part, clip: DOMRect, travel: number): PlannedLayer | undefined {
    const { target } = part;
    if (typeof target.animate !== "function") return;
    const box = target.getBoundingClientRect();
    const top = Math.max(0, clip.top, box.top);
    const bottom = Math.min(window.innerHeight, clip.bottom, box.bottom);
    if (box.width < 2 || box.height < 2 || bottom - top < Math.min(12, box.height * .45)
        || Math.min(window.innerWidth, clip.right, box.right) <= Math.max(0, clip.left, box.left)) return;
    const { display, opacity, visibility, translate } = window.getComputedStyle(target);
    if (visibility !== "visible" || Number(opacity) <= 0 || !["none", "0px", "0px 0px"].includes(translate)) return;
    // Non-replaced inline usernames in compact mode don't support transforms.
    const dy = display === "inline" && !(target instanceof HTMLImageElement)
        ? 0
        : Math.max(0, Math.min(travel, clip.bottom - box.bottom - 1));
    return { ...part, dy, alpha: Number(opacity) };
}

function flush() {
    frame = undefined;
    if (!dispatcher || reduced()) return clearWork();
    syncRoute();
    const now = performance.now();
    for (const [animation, { channel, row, id, target }] of running) {
        if (!inView(channel) || !row.isConnected || row.id !== id || !row.contains(target)) cancel(animation);
    }

    const candidates: Candidate[] = [];
    for (const ticket of waiting) {
        if (!inView(ticket.channel) || now - ticket.since >= pendingMs) {
            waiting.delete(ticket);
            continue;
        }
        let row: HTMLElement | null = null;
        let messageId = "";
        for (const id of ticket.ids) {
            const found = document.getElementById(rowId(ticket.channel, id));
            if (found?.matches(rowClass)) { row = found; messageId = id; break; }
        }
        if (!row) continue;
        const viewport = row.closest<HTMLElement>(viewportClass);
        if (!viewport || row.closest('[aria-hidden="true"]')) {
            waiting.delete(ticket);
            continue;
        }
        candidates.push({ ticket, row, messageId, viewport });
    }

    // Spend geometry/style reads on likely winners, not on all 40 rows we
    // might receive in one paint. Native rows outside the cap appear at once.
    const activeRows = new Set([...running.values()].map(({ row }) => row));
    const economy = isGlideEconomy();
    const quota = Math.max(0, Math.min(economy ? 2 : maxPerFrame, (economy ? 3 : maxActive) - activeRows.size));
    const layerCap = economy ? 5 : maxLayers;
    let layerBudget = Math.max(0, layerCap - running.size);
    const compact = economy || candidates.length >= 5 || activeRows.size >= 3;
    const plans: Planned[] = [];
    const viewports = new Map<HTMLElement, DOMRect>();
    candidates.sort((a, b) => Number(b.ticket.own) - Number(a.ticket.own) || b.ticket.since - a.ticket.since);
    for (const { ticket, row, messageId, viewport } of candidates) {
        if (plans.length >= quota || layerBudget <= 0) { waiting.delete(ticket); continue; }
        const parts = partsOf(row, messageId);
        if (!parts) continue;
        waiting.delete(ticket);
        let clip = viewports.get(viewport);
        if (!clip) viewports.set(viewport, clip = viewport.getBoundingClientRect());
        const layers: PlannedLayer[] = [];
        const limit = economy ? ticket.own ? 2 : 1 : parts.length;
        for (const part of parts) {
            if (layers.length >= limit || layerBudget <= 0) break;
            const travel = part.role === "message" ? (ticket.own ? 9 : 7) : (ticket.own ? 7 : 6);
            const layer = readLayer(part, clip, travel);
            if (!layer) continue;
            layers.push(layer);
            layerBudget--;
        }
        if (layers.length) plans.push({ ticket, row, layers });
    }

    const firstTick = document.timeline.currentTime;
    for (const { ticket, row, layers } of plans) {
        const duration = getMotionDuration(compact ? 205 : ticket.own ? 325 : 285);
        for (const { target, dy, alpha, role } of layers) {
            if (running.size >= layerCap) break;
            const y = compact ? Math.min(dy, 6) : dy;
            const frames: Keyframe[] = [
                { offset: 0, translate: `0 ${y}px` },
                { offset: .31, translate: `0 ${y * (role === "message" ? .57 : .43)}px` },
                { offset: 1, translate: "0 0" }
            ];
            // Preserve any native dimming, and never start a text row hidden.
            if (alpha >= .99) {
                frames[0].opacity = compact ? .84 : role === "avatar" ? .57 : ticket.own ? .61 : .71;
                frames[1].opacity = compact ? .95 : role === "message" ? .86 : .91;
                frames[2].opacity = 1;
            } else if (y < 1) continue;
            try {
                const animation = target.animate(frames, {
                    // Same start: the author's parts just settle a little
                    // earlier than the text, without a stagger timer.
                    duration: Math.round(duration * (role === "avatar" ? .89 : role === "author" ? .93 : 1)),
                    easing: "cubic-bezier(.26,.54,.34,1)"
                });
                running.set(animation, { channel: ticket.channel, row, target, id: row.id });
                if (typeof firstTick === "number") animation.startTime = firstTick;
                const stop = () => {
                    if (running.delete(animation) && !running.size && !waiting.size) clearWatch();
                };
                void animation.finished.then(stop, stop);
            } catch { }
        }
    }
    watch();
}

function updateMotionPreference() {
    if (reduced()) clearWork();
}

function onLogout() {
    clearWork();
    recent.clear();
    ownNonces.clear();
    ownOptimistic.clear();
    quietUntil.clear();
    primary = sidebar = undefined;
    scopes = [];
    scopesStale = true;
}

export function startMessageMotion() {
    if (dispatcher || !FluxDispatcher) return;
    dispatcher = FluxDispatcher;
    motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    motion.addEventListener("change", updateMotionPreference);
    AccessibilityStore?.addChangeListener(updateMotionPreference);
    SelectedChannelStore?.addChangeListener(syncRoute);
    ChannelSectionStore?.addChangeListener(syncRoute);
    dispatcher.subscribe("MESSAGE_CREATE", onCreate);
    dispatcher.subscribe("LOGOUT", onLogout);
    syncRoute();
}

export function stopMessageMotion() {
    dispatcher?.unsubscribe("MESSAGE_CREATE", onCreate);
    dispatcher?.unsubscribe("LOGOUT", onLogout);
    dispatcher = undefined;
    motion?.removeEventListener("change", updateMotionPreference);
    motion = undefined;
    AccessibilityStore?.removeChangeListener(updateMotionPreference);
    SelectedChannelStore?.removeChangeListener(syncRoute);
    ChannelSectionStore?.removeChangeListener(syncRoute);
    onLogout();
}
