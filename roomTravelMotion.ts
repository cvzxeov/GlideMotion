import { AccessibilityStore, ChannelStore, FluxDispatcher, PermissionsBits, PermissionStore, SelectedGuildStore } from "@webpack/common";

import { getMotionDuration, isFeatureEnabled } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";
import { getGuildRoomViewport } from "./roomScrollMotion";

const rootSelector = "#channels";
const rowSelector = ":is([class^='voiceUser_'],[class*=' voiceUser_'])";
const roomSelector = "a[href^='/channels/'],[data-list-item-id^='channels___']";
const movingAttr = "data-glide-room-travel-avatar";
const nameAttr = "data-glide-room-travel-name";
const unclippingAttr = "data-glide-room-travel-unclip";
const easing = "cubic-bezier(0.20, 0.68, 0.20, 1)";
const snowflake = /^\d{17,20}$/;
const eventName = "VOICE_STATE_UPDATES";
const point = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const limit = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

type Scope = { root: HTMLElement; scrollRoot: HTMLElement; guild: string; };
type Room = { id: string; header: HTMLElement; rank: number; };
type Nickname = { node: HTMLElement; text: string; x: number; y: number; width: number; };
type Row = {
    node: HTMLElement;
    avatar: HTMLElement;
    bounds: DOMRect;
    id?: string;
    label?: string;
    image?: HTMLImageElement;
    nickname?: Nickname;
};
type Layout = { scope: Scope; viewport: DOMRect; rooms: Map<string, Room>; rows: Map<string, Row[]>; };
type Move = { userId?: string; oldChannelId?: string | null; channelId?: string | null; };
type Ticket = {
    id: string;
    from: string;
    to: string;
    before: Layout;
    expires: number;
    solo: boolean;
    carry?: Row;
};
type Flight = {
    to: string;
    native?: HTMLElement;
    nickname?: Nickname;
    paintedBounds(): DOMRect;
    cleanup(): void;
};
type Position = { x: number; y: number; };

let active = false;
let scope: Scope | undefined;
let baseline: Layout | undefined;
let previousRoster: Layout | undefined;
let forgetRoster: number | undefined;
let rowsObserver: MutationObserver | undefined;
let lifecycle: MutationObserver | undefined;
let media: MediaQueryList | undefined;
let style: HTMLStyleElement | undefined;
let frame: number | undefined;
let rebindFrame: number | undefined;
let expiry: number | undefined;
let scrollIdle: number | undefined;
const pending = new Map<string, Ticket>();
const flying = new Map<string, Flight>();
const unclipped = new Map<HTMLElement, number>();
const nativeLayoutBounds = new WeakMap<HTMLElement, DOMRect>();

function reduced() {
    return media?.matches === true || AccessibilityStore?.useReducedMotion === true;
}

function visibleScope(): Scope | undefined {
    const guild = SelectedGuildStore?.getGuildId();
    const root = document.querySelector<HTMLElement>(rootSelector);
    if (!guild || !snowflake.test(guild) || !root?.isConnected) return;
    const scrollRoot = getGuildRoomViewport(root);
    if (!scrollRoot?.clientHeight) return;
    return { guild, root, scrollRoot };
}

function midpointInside(rect: DOMRect, viewport: DOMRect) {
    const { x, y } = point(rect);
    return x >= viewport.left && x <= viewport.right && y >= viewport.top && y <= viewport.bottom;
}

function viewportOf(root: HTMLElement) {
    const rect = root.getBoundingClientRect();
    const x = Math.max(0, rect.x + root.clientLeft);
    const y = Math.max(0, rect.y + root.clientTop);
    return new DOMRect(x, y, Math.max(0, Math.min(rect.right, x + root.clientWidth, window.innerWidth) - x),
        Math.max(0, Math.min(rect.bottom, y + root.clientHeight, window.innerHeight) - y));
}

function allowed(guild: string, id: string) {
    const channel = ChannelStore?.getChannel(id);
    return channel?.guild_id === guild && channel.type === 2 && PermissionStore?.can(PermissionsBits.VIEW_CHANNEL, channel) === true;
}

function roomId(node: HTMLElement, guild: string) {
    const href = /^\/channels\/(\d{17,20})\/(\d{17,20})(?:\/|$)/.exec(node.getAttribute("href") ?? "");
    if (href) return href[1] === guild ? href[2] : undefined;
    return /^channels___(\d{17,20})$/.exec(node.dataset.listItemId ?? "")?.[1];
}

function avatarOf(row: HTMLElement) {
    const css = [...row.classList].find(name => /^voiceUser_[\w]+$/.test(name));
    if (css) return row.querySelector<HTMLElement>(".avatar_" + css.slice("voiceUser_".length));
}

function avatarId(row: HTMLElement, avatar: HTMLElement, image?: HTMLImageElement) {
    const marked = row.dataset.userId ?? row.dataset.userid ?? avatar.dataset.userId;
    if (marked && snowflake.test(marked)) return marked;
    const source = image?.currentSrc || image?.getAttribute("src")
        || avatar.style.backgroundImage || window.getComputedStyle(avatar).backgroundImage;
    return /(?:^|https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net))\/(?:guilds\/\d{17,20}\/users\/(\d{17,20})\/avatars|avatars\/(\d{17,20}))\//.exec(source ?? "")?.slice(1).find(Boolean);
}

function nicknameOf(row: HTMLElement, bounds: DOMRect, viewport: DOMRect, label?: string): Nickname | undefined {
    if (!midpointInside(bounds, viewport)) return;
    const css = [...row.classList].find(name => /^voiceUser_[\w]+$/.test(name));
    let node = css && row.querySelector<HTMLElement>(".username_" + css.slice("voiceUser_".length)) || undefined;
    if (!node && label) {
        // Some client builds rename CSS modules. In that case accept just one real text leaf
        // whose content equals the native row's drag label, never the attribute alone.
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let match: HTMLElement | undefined;
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const parent = text.parentElement;
            if (!parent || parent === row || !(parent instanceof HTMLElement) || parent.childElementCount
                || text.textContent?.trim() !== label || parent.closest("[aria-hidden='true'],button,input,svg")) continue;
            if (match && match !== parent) return;
            match = parent;
        }
        node = match;
    }
    const text = node?.textContent?.trim();
    if (!node || !text || text.length > 100 || node.closest("[aria-hidden='true'],button,input,svg")) return;
    const rect = node.getBoundingClientRect();
    const look = window.getComputedStyle(node);
    if (rect.width < 5 || rect.height < 6 || !midpointInside(rect, viewport)
        || look.visibility !== "visible" || look.opacity === "0" && !node.hasAttribute(nameAttr)) return;
    const origin = point(bounds);
    return { node, text, x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width };
}

function snapshot(current: Scope): Layout {
    const { root, guild } = current;
    const rooms = new Map<string, Room>();
    const owners = new Map<HTMLElement, string | null>();
    const rows = new Map<string, Row[]>();
    const viewport = viewportOf(current.scrollRoot);
    for (const header of root.querySelectorAll<HTMLElement>(roomSelector)) {
        const id = roomId(header, guild);
        if (!id || rooms.has(id) || header.closest("[aria-hidden='true']") || !header.getClientRects().length) continue;
        rooms.set(id, { id, header, rank: rooms.size });
        for (let cursor = header.parentElement; cursor && cursor !== root; cursor = cursor.parentElement) {
            if (!owners.has(cursor)) owners.set(cursor, id);
            else if (owners.get(cursor) !== id) owners.set(cursor, null);
        }
    }
    const checked = new Map<string, boolean>();
    for (const row of root.querySelectorAll<HTMLElement>(rowSelector)) {
        let room: string | null | undefined;
        for (let cursor = row.parentElement; cursor && cursor !== root; cursor = cursor.parentElement) {
            if (owners.has(cursor)) {
                room = owners.get(cursor);
                break;
            }
        }
        if (!room || row.closest("[aria-hidden='true']")) continue;
        if (!checked.has(room)) checked.set(room, allowed(guild, room));
        if (!checked.get(room)) continue;
        const avatar = avatarOf(row);
        if (!avatar || window.getComputedStyle(avatar).visibility !== "visible") continue;
        const bounds = nativeLayoutBounds.get(avatar) ?? avatar.getBoundingClientRect();
        if (bounds.width < 5 || bounds.height < 5 || bounds.width > 64 || bounds.height > 64) continue;
        const image = avatar instanceof HTMLImageElement ? avatar : avatar.querySelector<HTMLImageElement>("img") ?? undefined;
        const id = avatarId(row, avatar, image);
        const label = row.dataset.dndName?.trim();
        if (!rows.has(room)) rows.set(room, []);
        const nickname = nicknameOf(row, bounds, viewport, label);
        rows.get(room)!.push({ node: row, avatar, bounds, id, label, image, nickname });
    }
    return { scope: current, viewport, rooms, rows };
}

function exact(rows: Row[], id: string) {
    const found = rows.filter(row => row.id === id);
    if (found.length === 1) return found[0];
}

function equivalent(a: Row, b: Row) {
    return a.node === b.node || a.id && a.id === b.id
        || !a.id && !b.id && a.label && a.label === b.label;
}

function endpoints(ticket: Ticket, next: Layout) {
    const from = ticket.before.rows.get(ticket.from) ?? [];
    const to = next.rows.get(ticket.to) ?? [];
    let left = exact(from, ticket.id);
    let arrived = exact(to, ticket.id);
    if ((!left || !arrived) && ticket.solo) {
        const remained = next.rows.get(ticket.from) ?? [];
        const existing = ticket.before.rows.get(ticket.to) ?? [];
        const removed = from.filter(row => !remained.some(current => equivalent(row, current)));
        const added = to.filter(row => !existing.some(current => equivalent(row, current)));
        if (removed.length === 1 && added.length === 1 && removed[0].label && removed[0].label === added[0].label
            && (!removed[0].id || removed[0].id === ticket.id) && (!added[0].id || added[0].id === ticket.id)
            && from.filter(row => row.label === removed[0].label).length === 1
            && to.filter(row => row.label === added[0].label).length === 1) {
            left ??= removed[0];
            arrived ??= added[0];
        }
    }
    return { left: ticket.carry ?? left, arrived };
}

function ensureLifecycle() {
    if (lifecycle || !document.body) return;
    const root = scope?.root;
    if (!root) return;
    lifecycle = new MutationObserver(records => {
        if (!root.isConnected) { detach(); return; }
        // If a still-connected channel list was reparented, watch its new path.
        for (const record of records) for (const node of record.removedNodes) {
            if (!node.contains(root)) continue;
            lifecycle?.disconnect();
            lifecycle = undefined;
            ensureLifecycle();
            return;
        }
    });
    for (let ancestor = root.parentNode; ancestor; ancestor = ancestor.parentNode) {
        lifecycle.observe(ancestor, { childList: true });
    }
}

function releaseLifecycle() {
    if (pending.size || flying.size) return;
    lifecycle?.disconnect();
    lifecycle = undefined;
}

function overlay(viewport: DOMRect) {
    const layer = document.createElement("div");
    layer.className = "vc-glide-room-travel";
    layer.inert = true;
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, {
        position: "fixed", zIndex: "1000", pointerEvents: "none", overflow: "hidden",
        left: viewport.left + "px", top: viewport.top + "px",
        width: viewport.width + "px", height: viewport.height + "px"
    });
    document.body.append(layer);
    return layer;
}

function exitAvatar(layer: HTMLElement, from: Row) {
    const shell = document.createElement("span");
    const size = Math.min(from.bounds.width, from.bounds.height);
    Object.assign(shell.style, {
        position: "absolute", left: "0", top: "0", width: size + "px", height: size + "px",
        borderRadius: "50%", overflow: "hidden", background: "var(--text-brand, #97a0fc)"
    });
    const img = from.image;
    if (img?.complete && img.naturalWidth > 0) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = Math.min(64, Math.ceil(size * window.devicePixelRatio));
        const context = canvas.getContext("2d");
        if (context) {
            try {
                context.drawImage(img, 0, 0, canvas.width, canvas.height);
                Object.assign(canvas.style, { display: "block", width: "100%", height: "100%" });
                shell.append(canvas);
            } catch { }
        }
    }
    layer.append(shell);
    return shell;
}

function exposePath(avatar: HTMLElement, root: HTMLElement) {
    const exposed: HTMLElement[] = [];
    for (let parent = avatar.parentElement; parent && parent !== root; parent = parent.parentElement) {
        const existing = unclipped.get(parent);
        const { overflowX, overflowY } = window.getComputedStyle(parent);
        if (!existing && ![overflowX, overflowY].some(value => /^(?:hidden|clip)$/.test(value))) continue;
        unclipped.set(parent, (existing ?? 0) + 1);
        parent.setAttribute(unclippingAttr, "");
        exposed.push(parent);
    }
    return () => {
        for (const node of exposed) {
            const count = unclipped.get(node) ?? 0;
            if (count > 1) unclipped.set(node, count - 1);
            else {
                unclipped.delete(node);
                node.removeAttribute(unclippingAttr);
            }
        }
    };
}

function trail(layer: HTMLElement, from: Position, to: Position, size: number, duration: number, viewport: DOMRect) {
    const travel = Math.abs(to.y - from.y);
    if (!isFeatureEnabled("motionBlur") || travel < 19) return;
    const economy = isGlideEconomy();
    const down = to.y > from.y;
    const streak = document.createElement("span");
    streak.className = "vc-glide-room-travel-streak";
    const width = limit(size * (economy ? .45 : .68), 6, economy ? 13 : 22);
    const length = limit(travel / (economy ? 10 : 5), 16, economy ? 32 : 70);
    Object.assign(streak.style, {
        position: "absolute", top: "0", left: "0", width: width + "px", height: length + "px",
        borderRadius: "999px",
        background: "linear-gradient(to " + (down ? "bottom" : "top")
            + ", transparent, color-mix(in srgb, var(--text-brand, #a4abff) 24%, transparent) 54%,"
            + " color-mix(in srgb, var(--text-brand, #a4abff) 90%, transparent))"
    });
    layer.append(streak);
    const peak = economy ? .51 : .83;
    return streak.animate([0, .16, .40, .65, .82, 1].map((p, index) => {
        const x = from.x + (to.x - from.x) * p - viewport.left - width / 2;
        const y = from.y + (to.y - from.y) * p - viewport.top + (down ? -length - size * .15 : size * .15);
        return { offset: p, translate: x + "px " + y + "px", opacity: [0, peak * .66, peak, peak * .48, 0, 0][index] };
    }), { duration, easing, fill: "backwards" });
}

function flyNickname(
    layer: HTMLElement, viewport: DOMRect, start: Position, finish: Position, from: Nickname | undefined,
    to: Nickname | undefined, duration: number, exits: boolean, enters: boolean
) {
    if (!from && !enters || !to && !exits || from && to && from.text !== to.text) return;
    const shown = to ?? from;
    if (!shown) return;
    const a = from ?? shown, b = to ?? shown;
    const text = document.createElement("span");
    text.className = "vc-glide-room-travel-nickname";
    text.textContent = shown.text;
    const look = shown.node.isConnected ? window.getComputedStyle(shown.node) : undefined;
    Object.assign(text.style, {
        position: "absolute", left: "0", top: "0", width: Math.min(244, Math.max(a.width, b.width)) + "px",
        overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
        font: look?.font || "500 14px/20px var(--font-primary, sans-serif)",
        color: look?.color || "var(--text-default, #e1e2e8)", letterSpacing: look?.letterSpacing || "normal",
        textShadow: "0 1px 3px var(--background-base-low, #22232b)"
    });
    text.dir = "auto";
    layer.append(text);
    const track = text.animate([0, 0.3, 0.75, 1].map((p, i) => {
        const x = start.x + a.x + (finish.x + b.x - start.x - a.x) * p - viewport.left;
        const y = start.y + a.y + (finish.y + b.y - start.y - a.y) * p - viewport.top;
        return { offset: p, translate: x + "px " + y + "px", opacity: [enters ? 0 : 1, 0.96, 0.96, exits ? 0 : 1][i] };
    }), { duration, easing, fill: "backwards" });
    to?.node.setAttribute(nameAttr, "");
    return track;
}

function fly(ticket: Ticket, view: Layout, left: Row | undefined, arrived: Row | undefined, direction: number) {
    if (flying.size >= 2 || reduced()) return;
    const { viewport } = view;
    const first = left && midpointInside(left.bounds, viewport);
    const last = arrived && midpointInside(arrived.bounds, viewport);
    if (!(first || last)) return;
    const fromRoom = view.rooms.get(ticket.from);
    const toRoom = view.rooms.get(ticket.to);
    if (!fromRoom || !toRoom) return;
    if (!first && midpointInside(fromRoom.header.getBoundingClientRect(), viewport)) return;
    if (!last && midpointInside(toRoom.header.getBoundingClientRect(), viewport)) return;

    const size = Math.min((last ? arrived! : left!).bounds.width, (last ? arrived! : left!).bounds.height);
    const start = first ? point(left!.bounds) : { x: point(arrived!.bounds).x, y: direction > 0 ? viewport.top - size : viewport.bottom + size };
    const finish = last ? point(arrived!.bounds) : { x: point(left!.bounds).x, y: direction > 0 ? viewport.bottom + size : viewport.top - size };
    if (Math.abs(finish.y - start.y) < 10 || (!(first && last) && Math.sign(finish.y - start.y) !== direction)) return;
    const duration = getMotionDuration(limit(240 + Math.sqrt(Math.abs(finish.y - start.y)) * 11, 250, 520));
    const layer = overlay(viewport);
    const native = last ? arrived!.avatar : undefined;
    const moving = native ?? exitAvatar(layer, left!);
    const releasePath = native ? exposePath(native, view.scope.scrollRoot) : undefined;
    if (native && arrived) {
        nativeLayoutBounds.set(native, arrived.bounds);
        native.setAttribute(movingAttr, window.getComputedStyle(native).position === "static" ? "static" : "");
    }
    const x0 = native ? start.x - finish.x : start.x - viewport.left - size / 2;
    const y0 = native ? start.y - finish.y : start.y - viewport.top - size / 2;
    const x1 = native ? 0 : finish.x - viewport.left - size / 2;
    const y1 = native ? 0 : finish.y - viewport.top - size / 2;
    let animation: Animation | undefined;
    let streak: Animation | undefined;
    let nameTween: Animation | undefined;
    const fromName = first ? left!.nickname : undefined;
    const toName = last ? arrived!.nickname : undefined;
    let stopped = false;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        animation?.cancel();
        streak?.cancel();
        nameTween?.cancel();
        if (nameTween) toName?.node.removeAttribute(nameAttr);
        if (native) {
            nativeLayoutBounds.delete(native);
            native.removeAttribute(movingAttr);
        }
        releasePath?.();
        layer.remove();
        if (flying.get(ticket.id)?.cleanup === stop) flying.delete(ticket.id);
        releaseLifecycle();
    };
    try {
        animation = moving.animate([
            { translate: x0 + "px " + y0 + "px", opacity: first ? 1 : 0 },
            { translate: x1 + "px " + y1 + "px", opacity: last ? 1 : 0 }
        ], { duration, easing, fill: "backwards" });
        streak = trail(layer, start, finish, size, duration, viewport);
        nameTween = flyNickname(layer, viewport, start, finish, fromName, toName, duration, !last, !first);
        const tick = document.timeline.currentTime;
        if (typeof tick === "number") {
            animation.startTime = tick;
            if (streak) streak.startTime = tick;
            if (nameTween) nameTween.startTime = tick;
        }
        const paintedBounds = () => {
            if (native?.isConnected) return native.getBoundingClientRect();
            const p = animation?.effect?.getComputedTiming().progress ?? 0;
            const x = start.x + (finish.x - start.x) * p;
            const y = start.y + (finish.y - start.y) * p;
            return new DOMRect(x - size / 2, y - size / 2, size, size);
        };
        flying.set(ticket.id, { to: ticket.to, native, nickname: nameTween ? toName : undefined, paintedBounds, cleanup: stop });
        ensureLifecycle();
        void animation.finished.then(stop, stop);
    } catch { stop(); }
}

function clearRosterHistory() {
    previousRoster = undefined;
    if (forgetRoster !== undefined) window.clearTimeout(forgetRoster);
    forgetRoster = undefined;
}

function rotateBaseline(next: Layout) {
    if (baseline && (baseline.rows.size !== next.rows.size || [...baseline.rows].some(([id, before]) => {
        const after = next.rows.get(id);
        return !after || before.length !== after.length || before.some((row, i) => row.node !== after[i].node);
    }))) {
        clearRosterHistory();
        previousRoster = baseline;
        forgetRoster = window.setTimeout(clearRosterHistory, 160);
    }
    baseline = next;
}

function settle() {
    if (!scope?.root.isConnected || reduced() || scope.guild !== SelectedGuildStore?.getGuildId()) {
        detach();
        return;
    }
    const next = snapshot(scope);
    for (const [id, ticket] of pending) {
        if (performance.now() > ticket.expires || !next.rooms.has(ticket.from) || !next.rooms.has(ticket.to)
            || !allowed(scope.guild, ticket.from) || !allowed(scope.guild, ticket.to)) {
            pending.delete(id);
            continue;
        }
        const { left, arrived } = endpoints(ticket, next);
        const sourceRoom = next.rooms.get(ticket.from)!;
        const targetRoom = next.rooms.get(ticket.to)!;
        if (!arrived && (!left || midpointInside(targetRoom.header.getBoundingClientRect(), next.viewport))) continue;
        if (!left && midpointInside(sourceRoom.header.getBoundingClientRect(), next.viewport)) continue;
        pending.delete(id);
        fly(ticket, next, left, arrived, Math.sign(targetRoom.rank - sourceRoom.rank));
    }
    rotateBaseline(next);
    releaseLifecycle();
}

function schedule() {
    if (frame !== undefined || scrollIdle !== undefined || !scope) return;
    frame = window.requestAnimationFrame(() => {
        frame = undefined;
        settle();
    });
}

function clearFlights() {
    pending.clear();
    for (const flight of flying.values()) flight.cleanup();
    for (const node of unclipped.keys()) node.removeAttribute(unclippingAttr);
    unclipped.clear();
    if (expiry !== undefined) window.clearTimeout(expiry);
    expiry = undefined;
    releaseLifecycle();
}

function detach() {
    rowsObserver?.disconnect();
    scope?.scrollRoot.removeEventListener("scroll", onScroll, true);
    scope = baseline = undefined;
    if (scrollIdle !== undefined) window.clearTimeout(scrollIdle);
    scrollIdle = undefined;
    clearRosterHistory();
    clearFlights();
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
}

function bind() {
    const current = visibleScope();
    if (current && scope?.root === current.root && scope.guild === current.guild && scope.scrollRoot === current.scrollRoot) return;
    detach();
    if (!active || !current || reduced()) return;
    scope = current;
    baseline = snapshot(current);
    rowsObserver ??= new MutationObserver(records => {
        const relevant = records.some(record => {
            if (record.target instanceof Element && record.target.closest(rowSelector)) return false;
            for (const nodes of [record.addedNodes, record.removedNodes]) for (const node of nodes) {
                if (node instanceof Element && (node.matches(rowSelector) || node.querySelector(rowSelector))) return true;
            }
            return false;
        });
        if (!relevant) return;
        if (pending.size) settle();
        else schedule();
    });
    rowsObserver.observe(current.root, { childList: true, subtree: true });
    current.scrollRoot.addEventListener("scroll", onScroll, { capture: true, passive: true });
}

function onScroll() {
    baseline = undefined;
    clearRosterHistory();
    clearFlights();
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    if (scrollIdle !== undefined) window.clearTimeout(scrollIdle);
    scrollIdle = window.setTimeout(() => {
        scrollIdle = undefined;
        schedule();
    }, 75);
}

function queueBind() {
    if (!active || reduced() || rebindFrame !== undefined) return;
    rebindFrame = window.requestAnimationFrame(() => {
        rebindFrame = undefined;
        bind();
    });
}

function onGuildOrMotion() {
    detach();
    bind();
    queueBind();
}

function onVoice({ voiceStates }: { voiceStates?: Move[]; }) {
    if (!active || reduced() || !Array.isArray(voiceStates) || voiceStates.length > 32) return;
    const moves = voiceStates.filter(state => state?.userId && state.oldChannelId && state.channelId && state.oldChannelId !== state.channelId);
    if (!moves.length) return;
    bind();
    if (!scope || !baseline || scrollIdle !== undefined) return;
    const old = baseline;
    const live = snapshot(scope);
    for (const { userId: id, oldChannelId: from, channelId: to } of moves.slice(0, 3)) {
        if (!id || !from || !to || !snowflake.test(id) || !old.rooms.has(from) || !live.rooms.has(to)
            || !allowed(scope.guild, from) || !allowed(scope.guild, to)) continue;
        const prior = flying.get(id);
        const carry = prior?.to === from && prior.native ? {
            node: prior.native, avatar: prior.native, bounds: prior.paintedBounds(), id, nickname: prior.nickname
        } : undefined;
        prior?.cleanup();
        const before = !carry && !exact(old.rows.get(from) ?? [], id) && exact(live.rows.get(from) ?? [], id) ? live : old;
        const solo = !voiceStates.some(update => update.userId !== id && update.oldChannelId !== update.channelId
            && [update.oldChannelId, update.channelId].some(channel => channel === from || channel === to));
        const ticket = { id, from, to, before, solo, carry, expires: performance.now() + 210 };
        if (!carry && previousRoster && !endpoints(ticket, live).left) {
            const historical = { ...ticket, before: previousRoster };
            const { left, arrived } = endpoints(historical, live);
            if (left && arrived && !live.rows.get(from)?.some(current => equivalent(left, current))) {
                ticket.before = previousRoster;
            }
        }
        pending.set(id, ticket);
    }
    if (!pending.size) return;
    ensureLifecycle();
    queueMicrotask(() => { if (pending.size) settle(); });
    schedule();
    if (expiry !== undefined) window.clearTimeout(expiry);
    expiry = window.setTimeout(() => {
        if (pending.size) settle();
        pending.clear();
        releaseLifecycle();
        expiry = undefined;
    }, 215);
}

export function startRoomTravelMotion() {
    if (active) return;
    active = true;
    media = window.matchMedia("(prefers-reduced-motion: reduce)");
    style = document.createElement("style");
    style.textContent = "[" + movingAttr + "] { z-index: 20; pointer-events: none !important; }"
        + "[" + movingAttr + "='static'] { position: relative; }"
        + "[" + nameAttr + "] { opacity: 0 !important; }"
        + "[" + unclippingAttr + "] { overflow: visible !important; }";
    document.head.append(style);
    media.addEventListener("change", onGuildOrMotion);
    AccessibilityStore?.addChangeListener(onGuildOrMotion);
    SelectedGuildStore?.addChangeListener(onGuildOrMotion);
    FluxDispatcher?.subscribe(eventName, onVoice);
    window.addEventListener("resize", onScroll);
    bind();
    queueBind();
}

export function stopRoomTravelMotion() {
    if (!active) return;
    active = false;
    window.removeEventListener("resize", onScroll);
    FluxDispatcher?.unsubscribe(eventName, onVoice);
    SelectedGuildStore?.removeChangeListener(onGuildOrMotion);
    AccessibilityStore?.removeChangeListener(onGuildOrMotion);
    media?.removeEventListener("change", onGuildOrMotion);
    media = undefined;
    if (rebindFrame !== undefined) window.cancelAnimationFrame(rebindFrame);
    rebindFrame = undefined;
    detach();
    style?.remove();
    style = undefined;
}
