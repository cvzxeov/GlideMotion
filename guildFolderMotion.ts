import { AccessibilityStore, ExpandedGuildFolderStore, SortedGuildStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";
import { isGlideEconomy } from "./motionBudget";

const rail = "nav.wrapper_5dqHTG .tree_5dqHTG .scroller_5dqHTG";
const group = ".folderGroup_RTMSuZ";
const button = ".folderButton_RTMSuZ[aria-expanded][aria-owns^='folder-items-']";
const inner = ".folderButtonInner_RTMSuZ";
const lane = ".folderButtonContent_RTMSuZ";
const glyph = ".folderIcon_RTMSuZ";
const preview = ".folderPreviewWrapper_RTMSuZ";
const thumb = ".folderPreview_RTMSuZ > .folderPreviewGuildIcon_RTMSuZ";
const list = ".folderGuildsList_RTMSuZ";
const guildItem = "[data-list-item-id^='guildsnav___']";
const guildArt = ".icon_JJ-hgR, .acronym_JJ-hgR";
const drag = ".folderDragPreview_RTMSuZ, .sorting_IaPwK5, [data-drop-hovering='true']";
const owned = "data-glide-folder-visual";
const motion = "data-glide-folder-flight";
const hidden = "data-glide-folder-hide";
const height = "--glide-folder-height";
const collapsed = "--glide-folder-collapse-y";
const easing = "cubic-bezier(.20,.72,.24,1)";
const numberId = /^\d{1,20}$/;
const guildId = /^\d{16,20}$/;
const waitMs = 260;

type Mini = { node: HTMLElement; id?: string; box: DOMRect; };
type Art = { image?: HTMLImageElement; text?: string; color: string; background: string; font: string; radius: string; };
type Guild = { id: string; node: HTMLElement; visual: HTMLElement; art?: HTMLElement; box: DOMRect; shot?: Art; };
type Kind = "preview" | "icon";
type Paint = { box: DOMRect; opacity: number; };
type View = { root: HTMLElement; top: number; view: DOMRect; };
type Shot = View & {
    id: string; open: boolean; at: number; mini: Mini[]; guilds: Guild[]; nearby: Map<string, DOMRect>;
    moving: Map<string, Paint>;
    origin: DOMRect;
    kind: Kind;
};
type Ticket = { from: Shot; open: boolean; };
type Folder = { box: HTMLElement; button: HTMLElement; inner: HTMLElement; glyph?: HTMLElement; preview?: HTMLElement; list?: HTMLElement; };
type Flight = { root: HTMLElement; icons: Map<string, HTMLElement>; done: () => void; };

let active = false;
let preference: MediaQueryList | undefined;
let style: HTMLStyleElement | undefined;
let observer: MutationObserver | undefined;
let retry: number | undefined;
let expires: number | undefined;
let releaseArm: number | undefined;
let armed: Shot | undefined;
let playing: Flight | undefined;
let expanded = new Set<string>();
const pending = new Map<string, Ticket>();
const variants = new WeakMap<HTMLElement, Kind>();

function reduced() {
    return preference?.matches === true || AccessibilityStore?.useReducedMotion === true
        || document.documentElement.classList.contains("reduce-motion");
}

function expandedNow() {
    return new Set(Array.from(ExpandedGuildFolderStore?.getExpandedFolders() ?? [], id => String(id)));
}

function folderId(node: HTMLElement) {
    const id = node.getAttribute("aria-owns")?.slice("folder-items-".length);
    return id && numberId.test(id) ? id : undefined;
}

function viewOf(root: HTMLElement): View | undefined {
    if (!root.isConnected || root.closest(".vc-betterFolders-sidebar, [aria-hidden=true]") || root.clientHeight < 80) return;
    const rect = root.getBoundingClientRect();
    const left = Math.max(0, rect.x + root.clientLeft);
    const top = Math.max(0, rect.y + root.clientTop);
    const width = Math.min(window.innerWidth, rect.right, left + root.clientWidth) - left;
    const validHeight = Math.min(window.innerHeight, rect.bottom, top + root.clientHeight) - top;
    if (width < 10 || validHeight < 60 || width > validHeight * 1.15) return;
    return { root, top: root.scrollTop, view: new DOMRect(left, top, width, validHeight) };
}

function inside(rect: DOMRect, bounds: DOMRect) {
    return rect.width >= 4 && rect.height >= 4 && rect.x < bounds.right && rect.right > bounds.left
        && rect.y < bounds.bottom && rect.bottom > bounds.top;
}

function folderOf(root: HTMLElement, id: string): Folder | undefined {
    const trigger = root.querySelector<HTMLElement>(button + '[aria-owns="folder-items-' + id + '"]');
    const box = trigger?.closest<HTMLElement>(group);
    const innerBox = trigger?.querySelector<HTMLElement>(inner);
    if (!trigger || !box || !innerBox) return;
    const tile = innerBox.querySelector<HTMLElement>(lane + " " + preview) ?? undefined;
    const icon = innerBox.querySelector<HTMLElement>(glyph) ?? undefined;
    const members = box.querySelector<HTMLElement>(list + '[id="folder-items-' + id + '"]') ?? undefined;
    return { box, button: trigger, inner: innerBox, glyph: icon, preview: tile, list: members };
}

function miniatures(folder: Folder): Mini[] {
    return [...(folder.preview?.querySelectorAll<HTMLElement>(thumb) ?? [])].slice(0, 4).map(node => {
        const image = node.style.backgroundImage || window.getComputedStyle(node).backgroundImage;
        const id = /\/icons\/(\d{16,20})\//.exec(image)?.[1];
        return { node, id, box: node.getBoundingClientRect() };
    });
}

function memberIcons(folder: Folder): Guild[] {
    if (!folder.list) return [];
    return [...folder.list.querySelectorAll<HTMLElement>(guildItem)].flatMap(node => {
        const id = node.dataset.listItemId?.slice("guildsnav___".length);
        if (!id || !guildId.test(id)) return [];
        const art = node.querySelector<HTMLElement>(guildArt) ?? undefined;
        const visual = node.closest<HTMLElement>(".blobContainer_IaPwK5") ?? node;
        return [{ id, node, visual, art, box: (art ?? visual).getBoundingClientRect() }];
    });
}

function appears(element: HTMLElement | undefined, until: HTMLElement) {
    for (let node = element; node && until.contains(node); node = node.parentElement ?? undefined) {
        const css = window.getComputedStyle(node);
        if (css.display === "none" || css.visibility !== "visible" || Number(css.opacity) <= .01) return false;
        if (node === until) return true;
    }
    return false;
}

function readArt(node: HTMLElement | undefined): Art | undefined {
    if (!node) return;
    const image = node instanceof HTMLImageElement && node.complete && node.naturalWidth > 0 ? node : undefined;
    const acronym = node.matches(".acronym_JJ-hgR") ? node.textContent?.trim() : undefined;
    const text = acronym && acronym.length <= 8 ? acronym : undefined;
    if (!image && !text) return;
    const css = window.getComputedStyle(node);
    return { image, text, color: css.color, background: css.backgroundColor, font: css.font, radius: css.borderRadius };
}

function knownOrder(id: string, members: Guild[]) {
    const order = SortedGuildStore?.getGuildFolders().find(folder => String(folder.folderId) === id)?.guildIds;
    return order && order.length === members.length && order.every((value, i) => value === members[i].id) ? order : undefined;
}

function nearby(view: View, excluded: Set<string>, padding = 0) {
    const bounds = new DOMRect(view.view.x, view.view.y - padding, view.view.width, view.view.height + padding * 2);
    const nodes = new Map<string, { el: HTMLElement; rect: DOMRect; }>();
    for (const item of view.root.querySelectorAll<HTMLElement>(guildItem)) {
        const name = item.dataset.listItemId!;
        const box = item.closest<HTMLElement>(group);
        const parent = box?.querySelector<HTMLElement>(button);
        const owner = parent && folderId(parent);
        if (owner && excluded.has(owner)) continue;
        let el: HTMLElement;
        if (item.matches(button)) {
            // Moving this small header avoids promoting an entire open folder.
            el = item.closest<HTMLElement>(".folderHeader_RTMSuZ") ?? item;
        } else {
            const id = name.slice("guildsnav___".length);
            if (!guildId.test(id)) continue;
            const subtree = item.closest<HTMLElement>(list);
            if (subtree && (!parent || parent.getAttribute("aria-expanded") !== "true"
                || !inside(item.getBoundingClientRect(), subtree.getBoundingClientRect()))) continue;
            el = item.closest<HTMLElement>(".blobContainer_IaPwK5") ?? item;
        }
        const rect = el.getBoundingClientRect();
        if (inside(rect, bounds)) nodes.set(name, { el, rect });
    }
    return nodes;
}

function capture(root: HTMLElement, id: string, open: boolean): Shot | undefined {
    const view = viewOf(root);
    const folder = view && folderOf(root, id);
    if (!view || !folder || !inside(folder.inner.getBoundingClientRect(), view.view) || root.querySelector(drag)) return;
    const moving = new Map<string, Paint>();
    if (playing?.root === root) {
        for (const [key, node] of playing.icons) {
            if (node.isConnected) moving.set(key, {
                box: node.getBoundingClientRect(), opacity: Number(window.getComputedStyle(node).opacity)
            });
        }
    }
    const origin = folder.inner.getBoundingClientRect();
    const mini = miniatures(folder);
    const canPreview = appears(folder.preview, folder.inner) && mini.length > 0;
    const visiblePreviews = canPreview && mini.some(item => inside(item.box, origin) && appears(item.node, folder.inner));
    const priorKind = variants.get(folder.box);
    const kind = open ? priorKind ?? (canPreview ? "preview" : "icon") : visiblePreviews ? "preview" : "icon";
    variants.set(folder.box, kind);
    const guilds = open ? memberIcons(folder) : [];
    const economy = isGlideEconomy();
    for (const guild of guilds) {
        const paint = moving.get(id + "/" + guild.id);
        const point = paint?.box ?? guild.box;
        if (!economy && inside(point, view.view) && (kind === "icon" || !guild.art?.hasAttribute(hidden))
            && (paint ? paint.opacity > .1 : guild.art && appears(guild.art, folder.box))) guild.shot = readArt(guild.art);
    }
    return {
        ...view, id, open, at: performance.now(), mini, guilds, origin, kind,
        nearby: new Map([...nearby(view, new Set([id]))].map(([key, { rect }]) => [key, rect])), moving
    };
}

function onIntent(event: Event) {
    if (!active || reduced() || !(event.target instanceof Element)) return;
    if (event instanceof KeyboardEvent && (event.repeat || !["Enter", " ", "ArrowLeft", "ArrowRight"].includes(event.key))) return;
    const trigger = event.target.closest<HTMLElement>(button);
    const root = trigger?.closest<HTMLElement>(rail);
    const id = trigger && folderId(trigger);
    if (!root || !id) return;
    armed = capture(root, id, trigger.getAttribute("aria-expanded") === "true");
    if (releaseArm !== undefined) window.clearTimeout(releaseArm);
    releaseArm = window.setTimeout(() => { armed = undefined; releaseArm = undefined; }, 245);
}

function stopWatch() {
    observer?.disconnect();
    observer = undefined;
    if (retry !== undefined) window.cancelAnimationFrame(retry);
    if (expires !== undefined) window.clearTimeout(expires);
    retry = expires = undefined;
}

function reset() {
    pending.clear();
    armed = undefined;
    if (releaseArm !== undefined) window.clearTimeout(releaseArm);
    releaseArm = undefined;
    stopWatch();
    playing?.done();
}

function onState() {
    const next = expandedNow();
    const changes = [...new Set([...expanded, ...next])].filter(id => expanded.has(id) !== next.has(id));
    const previous = expanded;
    expanded = next;
    if (!active || reduced() || !changes.length) return;
    const root = armed?.root ?? [...document.querySelectorAll<HTMLElement>(rail)].find(node => !!viewOf(node));
    if (!root) return;
    for (const id of changes.slice(0, 3)) {
        if (!numberId.test(id)) continue;
        const open = next.has(id);
        const shot = armed?.id === id && armed.open === previous.has(id) && performance.now() - armed.at < 245
            ? armed : undefined;
        const native = folderOf(root, id);
        // Some callers toggle without a pointer event. Read only if the previous DOM
        // is actually still present; never make up old positions after React commits.
        const from = shot ?? (native && (native.button.getAttribute("aria-expanded") === "true") === previous.has(id)
            ? capture(root, id, previous.has(id)) : undefined);
        if (from && from.open !== open) pending.set(id, { from, open });
        else pending.delete(id);
    }
    armed = undefined;
    if (!pending.size) return;
    if (!observer) {
        observer = new MutationObserver(flush);
        observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-expanded", "class", "data-drop-hovering"] });
    }
    queueMicrotask(flush);
    if (retry === undefined) retry = window.requestAnimationFrame(() => { retry = undefined; flush(); });
    if (expires !== undefined) window.clearTimeout(expires);
    expires = window.setTimeout(() => {
        flush();
        pending.clear();
        stopWatch();
    }, waitMs);
}

function pinLength(folder: Folder, count: number) {
    if (!folder.list || count < 1) return;
    const css = window.getComputedStyle(folder.box);
    const px = (value: string) => /^-?\d+(?:\.\d+)?px$/.test(value.trim()) ? Number.parseFloat(value) : undefined;
    const avatar = px(css.getPropertyValue("--guildbar-avatar-size"));
    const header = px(css.getPropertyValue("--guildbar-folder-size"));
    const gap = px(window.getComputedStyle(folder.list).rowGap) ?? px(css.getPropertyValue("--space-xs"));
    const bottom = px(css.getPropertyValue("--space-4"));
    if (avatar === undefined || header === undefined || gap === undefined || bottom === undefined) return;
    // Confirmed native full-area formula; no ongoing height animation is needed
    // under the inverse transforms while native inline height catches up behind it.
    const result = count * (avatar + gap) - (header - avatar) / 2 + bottom;
    return result >= 20 && result < 12000 ? result : undefined;
}

function flush() {
    if (!active || reduced()) { reset(); return; }
    const tickets: { ticket: Ticket; folder: Folder; }[] = [];
    let root: HTMLElement | undefined;
    for (const [id, ticket] of pending) {
        const candidate = ticket.from.root;
        if (!candidate.isConnected || candidate.querySelector(drag) || Math.abs(candidate.scrollTop - ticket.from.top) > 1.5
            || performance.now() - ticket.from.at > waitMs + 245) {
            pending.delete(id);
            continue;
        }
        const folder = folderOf(candidate, id);
        if (!folder || (folder.button.getAttribute("aria-expanded") === "true") !== ticket.open
            || ticket.open && !folder.list?.querySelector(guildItem)) continue;
        root ??= candidate;
        if (root !== candidate) continue;
        pending.delete(id);
        tickets.push({ ticket, folder });
    }
    if (!pending.size) stopWatch();
    if (root && tickets.length) animate(root, tickets);
}

function toward(origin: DOMRect, index: number, size: number) {
    return new DOMRect(origin.x + (origin.width - size) / 2 + (index % 2 ? 2 : -2),
        origin.y + (origin.height - size) / 2 + 5, size, size);
}

function pose(rect: DOMRect, base: DOMRect): Keyframe {
    return {
        translate: (rect.x - base.x) + "px " + (rect.y - base.y) + "px",
        scale: rect.width / base.width + " " + rect.height / base.height,
        transformOrigin: "top left"
    };
}

function rowPose(rect: DOMRect, base: DOMRect): Keyframe {
    // The native wrapper's longhand scale is already pinned to 1; a separate
    // transform layer keeps the real guild icon's own unfolding size visible.
    return {
        transform: "translate(" + (rect.x - base.x) + "px," + (rect.y - base.y) + "px)"
            + " scale(" + rect.width / base.width + "," + rect.height / base.height + ")",
        transformOrigin: "top left"
    };
}

function visualLayer(view: DOMRect) {
    const layer = document.createElement("div");
    layer.className = "vc-glide-folder-echo";
    layer.inert = true;
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, {
        position: "fixed", zIndex: "999", pointerEvents: "none", overflow: "hidden",
        left: view.left + "px", top: view.top + "px", width: view.width + "px", height: view.height + "px"
    });
    document.body.append(layer);
    return layer;
}

function placeArt(layer: HTMLElement, view: DOMRect, rect: DOMRect, art: Art) {
    const shell = document.createElement("span");
    Object.assign(shell.style, {
        position: "absolute", display: "grid", placeItems: "center", overflow: "hidden",
        left: rect.x - view.x + "px", top: rect.y - view.y + "px", width: rect.width + "px", height: rect.height + "px",
        color: art.color, backgroundColor: art.background, font: art.font, borderRadius: art.radius && art.radius !== "0px" ? art.radius : "11px",
        whiteSpace: "nowrap"
    });
    if (art.image) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = Math.min(80, Math.ceil(Math.max(rect.width, rect.height) * window.devicePixelRatio));
        const context = canvas.getContext("2d");
        if (!context) return;
        try { context.drawImage(art.image, 0, 0, canvas.width, canvas.height); } catch { return; }
        Object.assign(canvas.style, { display: "block", width: "100%", height: "100%" });
        shell.append(canvas);
    } else {
        shell.textContent = art.text ?? "";
    }
    layer.append(shell);
    return shell;
}

function animate(root: HTMLElement, tickets: { ticket: Ticket; folder: Folder; }[]) {
    const viewport = viewOf(root);
    if (!viewport) return;
    // Native rows can arrive a few frames after a reverse click. Re-read the
    // old visual before taking it down, never rewind the flight to click time.
    for (const { ticket: { from } } of tickets) {
        if (playing?.root === root) {
            for (const [key, node] of playing.icons) {
                if (key.startsWith(from.id + "/") && node.isConnected) from.moving.set(key, {
                    box: node.getBoundingClientRect(), opacity: Number(window.getComputedStyle(node).opacity)
                });
            }
        } else if (performance.now() - from.at > 50) from.moving.clear();
    }
    playing?.done();
    const all = new Set(tickets.map(({ ticket }) => ticket.from.id));
    const tracks: Animation[] = [];
    const restore: (() => void)[] = [];
    const icons = new Map<string, HTMLElement>();
    let echo: HTMLElement | undefined;
    let longest = 0;
    let timeout: number | undefined;
    let finished = false;
    const done = () => {
        if (finished) return;
        finished = true;
        if (timeout !== undefined) window.clearTimeout(timeout);
        for (const track of tracks) track.cancel();
        for (const undo of restore.reverse()) undo();
        if (playing?.done === done) playing = undefined;
    };
    const flag = (node: HTMLElement, key: string, value: string) => {
        if (node.hasAttribute(key)) return;
        node.setAttribute(key, value);
        restore.push(() => node.removeAttribute(key));
    };
    const css = (node: HTMLElement, key: string, value: string) => {
        const old = node.style.getPropertyValue(key), priority = node.style.getPropertyPriority(key);
        node.style.setProperty(key, value);
        restore.push(() => old ? node.style.setProperty(key, old, priority) : node.style.removeProperty(key));
    };
    try {
        for (const { ticket, folder } of tickets) {
            const listCount = folder.list?.children.length ?? 0;
            const expected = SortedGuildStore?.getGuildFolders().find(entry => String(entry.folderId) === ticket.from.id)?.guildIds?.length;
            const finalHeight = ticket.open ? (expected === listCount ? pinLength(folder, listCount) : undefined) : 0;
            const mode = ticket.from.kind + "-" + (ticket.open ? "open" : "closed");
            if (ticket.from.kind === "preview") css(folder.box, collapsed, -folder.inner.getBoundingClientRect().height + "px");
            if (folder.list && finalHeight !== undefined) {
                css(folder.list, height, finalHeight + "px");
                flag(folder.list, owned, "height");
            }
            flag(folder.box, owned, mode);
        }
        if (Math.abs(root.scrollTop - viewport.top) > 1.5) { done(); return; }

        const economy = isGlideEconomy();
        const duration = getMotionDuration(280);
        const wave = getMotionDuration(19);
        const rowDuration = getMotionDuration(224);
        const play = (el: HTMLElement, frames: Keyframe[], d: number, delay = 0, fill: FillMode = "backwards") => {
            tracks.push(el.animate(frames, { duration: d, delay, easing, fill }));
            longest = Math.max(longest, d + delay);
        };
        for (const { ticket, folder } of tickets) {
            const { from, open } = ticket;
            const members = open ? memberIcons(folder) : from.guilds;
            const order = knownOrder(from.id, members);
            const nextMini = from.kind === "preview" ? miniatures(folder) : [];
            const matched = new Set<string>();
            for (const [i, node] of nextMini.entries()) {
                const actual = open ? from.mini[i] : node;
                const id = actual?.id ?? order?.[i];
                if (!actual || !id || node.id && node.id !== id) continue;
                const member = members.find(guild => guild.id === id);
                if (!member) continue;
                const painted = from.moving.get(from.id + "/" + id)?.box;
                const start = painted ?? (open ? actual.box : member.box);
                const end = open ? member.box : node.box;
                const base = node.box;
                if (!inside(start, viewport.view) || !inside(end, viewport.view)
                    || base.width < 5 || base.height < 5 || Math.abs(start.y - end.y) < 3) continue;
                flag(node.node, motion, "true");
                play(node.node, [pose(start, base), pose(end, base)], getMotionDuration(258), 0, "both");
                icons.set(from.id + "/" + id, node.node);
                matched.add(id);
                if (open && member.art) flag(member.art, hidden, "true");
            }
            const origin = folder.inner.getBoundingClientRect();
            const unused = members.filter(item => !matched.has(item.id));
            if (open) {
                let index = 0;
                for (const member of unused) {
                    const base = member.visual.getBoundingClientRect();
                    if (!inside(base, viewport.view) || index >= (economy ? 5 : 11)) continue;
                    const key = from.id + "/" + member.id;
                    const previous = from.moving.get(key);
                    const start = previous?.box ?? toward(from.origin, index, 14);
                    const delay = previous ? 0 : Math.min(index, 6) * wave;
                    const settled = rowPose(base, base);
                    const initial = { ...rowPose(start, base), opacity: previous?.opacity ?? (index ? 0 : .18) };
                    const middle = !previous ? [
                        { ...rowPose(new DOMRect(base.x, base.y - 5, base.width, base.height), base), opacity: .94, offset: .78 }
                    ] : [];
                    play(member.visual, [initial, ...middle, { ...settled, opacity: 1 }], rowDuration, delay);
                    icons.set(key, member.visual);
                    index++;
                }
            } else {
                const shown = unused.filter(item => item.shot && inside(from.moving.get(from.id + "/" + item.id)?.box ?? item.box, viewport.view))
                    .slice(0, economy ? 0 : 11).reverse();
                for (const [i, member] of shown.entries()) {
                    const key = from.id + "/" + member.id;
                    const previous = from.moving.get(key);
                    const start = previous?.box ?? member.box;
                    if (!echo) {
                        echo = visualLayer(viewport.view);
                        const layer = echo;
                        restore.push(() => layer.remove());
                    }
                    const clone = placeArt(echo, viewport.view, start, member.shot!);
                    if (!clone) continue;
                    const end = toward(origin, i, 13);
                    play(clone, [{ ...pose(start, start), opacity: previous?.opacity ?? 1 },
                        { ...pose(end, start), opacity: 0 }], rowDuration, Math.min(i, 5) * wave, "both");
                    icons.set(key, clone);
                }
            }
            if (from.kind === "icon" && folder.glyph && inside(folder.glyph.getBoundingClientRect(), origin)) {
                play(folder.glyph, [
                    { rotate: open ? "-10deg" : "8deg", scale: ".87" },
                    { rotate: open ? "4deg" : "-3deg", scale: "1.09", offset: .58 },
                    { rotate: "0deg", scale: "1" }
                ], duration);
            }
        }

        const positioned = nearby(viewport, all, Math.min(290, viewport.view.height));
        const first = tickets[0].ticket.from.nearby;
        let count = 0;
        for (const [id, { el, rect }] of positioned) {
            if (count >= (economy ? 8 : 22)) break;
            const old = first.get(id);
            if (!old || Math.abs(rect.y - old.y) < 1.5) continue;
            play(el, [{ translate: "0 " + (old.y - rect.y) + "px" }, { translate: "0 0" }], duration);
            count++;
        }
        if (!tracks.length) { done(); return; }
        const at = document.timeline.currentTime;
        if (typeof at === "number") for (const track of tracks) track.startTime = at;
        playing = { root, icons, done };
        void Promise.allSettled(tracks.map(track => track.finished)).then(done);
        timeout = window.setTimeout(done, longest + 80);
    } catch { done(); }
}

function onScroll(event: Event) {
    if (event.target === playing?.root || [...pending.values()].some(ticket => ticket.from.root === event.target)) reset();
}

function onDrag(event: Event) {
    if (event.target instanceof Element && event.target.closest(rail)) reset();
}

export function startGuildFolderMotion() {
    if (active) return;
    active = true;
    expanded = expandedNow();
    preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    preference.addEventListener("change", reset);
    AccessibilityStore?.addChangeListener(reset);
    ExpandedGuildFolderStore?.addChangeListener(onState);
    style = document.createElement("style");
    const pin = "[" + owned + "]";
    const owns = (mode: string) => group + "[" + owned + "='" + mode + "']";
    const opening = ":is(" + owns("icon-open") + "," + owns("preview-open") + ")";
    const previewMode = ":is(" + owns("preview-open") + "," + owns("preview-closed") + ")";
    style.textContent =
        group + pin + "{z-index:3}" +
        previewMode + " " + inner + "{overflow:visible!important}" +
        previewMode + " " + lane + "{transition:none!important}" +
        owns("preview-open") + " " + lane + "{transform:none!important}" +
        owns("preview-closed") + " " + lane + "{transform:translateY(var(" + collapsed + "))!important}" +
        owns("preview-closed") + " .folderIconWrapper_RTMSuZ{visibility:hidden!important}" +
        owns("preview-open") + " " + preview + "{background:transparent!important}" +
        opening + " " + list + "{overflow:visible!important}" +
        opening + " " + list + " .blobContainer_IaPwK5{scale:1!important}" +
        owns("preview-open") + " " + thumb + ":not([" + motion + "]){visibility:hidden!important}" +
        "[" + motion + "]{transform-origin:top left;pointer-events:none!important}" +
        "[" + hidden + "]{opacity:0!important}" +
        list + "[" + owned + "='height']{height:var(" + height + ")!important}";
    document.head.append(style);
    document.addEventListener("click", onIntent, true);
    document.addEventListener("keydown", onIntent, true);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("dragstart", onDrag, true);
    document.addEventListener("dragover", onDrag, true);
}

export function stopGuildFolderMotion() {
    if (!active) return;
    active = false;
    document.removeEventListener("click", onIntent, true);
    document.removeEventListener("keydown", onIntent, true);
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("dragstart", onDrag, true);
    document.removeEventListener("dragover", onDrag, true);
    preference?.removeEventListener("change", reset);
    preference = undefined;
    AccessibilityStore?.removeChangeListener(reset);
    ExpandedGuildFolderStore?.removeChangeListener(onState);
    reset();
    expanded.clear();
    style?.remove();
    style = undefined;
}
