import { AccessibilityStore, EditMessageStore, PendingReplyStore, SelectedChannelStore, UploadAttachmentStore } from "@webpack/common";

import { getMotionDuration } from "./glideSettings";

const form = "form.form_z_gUBg, form.form_UU236g, .channelTextArea_z_gUBg, .channelTextArea_UU236g";
const reply = ".clipContainer_rE8-46 .replyBar_rE8-46";
const tray = "ul.channelAttachmentArea_iH8bsl, .uploadsContainer_F1QRau";
const cards = ".upload_JyxBSo, .attachmentListItem_AJc0X5";
const ops = ".operations_h_zE4S";
const protectedNode = "video, canvas, iframe, object, embed, input, textarea, [contenteditable=true]";
const inLayer = "[data-popout-root], [role=dialog], [aria-hidden=true]";
const easing = "cubic-bezier(.22,.62,.20,1)";
type Kind = "reply" | "upload" | "edit";
type Box = { x: number; y: number; w: number; h: number; };
type State = { reply: string; edit: string; upload: number; };
type Sample = { items: Map<HTMLElement, Box>; box?: Box; anchor?: Box; scroll?: number; };
type Job = { kind: Kind; channel: string; prev: string | number; before: Sample; observer: MutationObserver; timer: number; raf?: number; };
type Flight = { kind: Kind; node: HTMLElement; shell?: boolean; guard?: MutationObserver; };
const jobs = new Map<Kind, Job>();
const effects = new Map<Animation, Flight>();
const previous = new Map<Kind, Sample>();
let active: MediaQueryList | undefined;
let nav: EventTarget | undefined;
let channel = "";
let keys: State = { reply: "", edit: "", upload: 0 };
let composing = false;

function locationId() {
    return /^\/channels\/(?:@me|\d+)\/(\d+)(?:\/\d+)?\/?$/.exec(location.pathname)?.[1] ?? "";
}

function read(kind: Kind) {
    if (!channel) return kind === "upload" ? 0 : "";
    if (kind === "reply") return PendingReplyStore?.getPendingReply(channel)?.message?.id ?? "";
    if (kind === "edit") return EditMessageStore?.getEditingMessage(channel)?.id ?? "";
    // Ordinary channel draft count only. Never read a File, upload payload, URL or the Slate value.
    return UploadAttachmentStore?.getUploadCount(channel, 0) ?? 0;
}

function reduced() {
    return !active || document.hidden || composing || active.matches || AccessibilityStore?.useReducedMotion || document.documentElement.classList.contains("reduce-motion");
}

function box(el: HTMLElement): Box | undefined {
    if (!el.isConnected || el.closest(inLayer) || !el.getClientRects().length || getComputedStyle(el).visibility !== "visible") return;
    const r = el.getBoundingClientRect();
    if (r.width > 2 && r.height > 2 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight)
        return { x: r.left, y: r.top, w: r.width, h: r.height };
}

function composer() {
    const app = document.getElementById("app-mount");
    if (!app) return;
    const candidates = [...app.querySelectorAll<HTMLElement>(form)].filter(e => !e.closest("[id^='chat-messages-']") && box(e));
    // The outer form and its nested channelTextArea belong to the same composer.
    const distinct = candidates.filter(e => !candidates.some(p => p !== e && p.contains(e)));
    if (distinct.length === 1) return distinct[0];
    // Multiple independent panels can have different drafts: never guess which one owns this channel.
}

function row(id: string) {
    return /^\d+$/.test(id) ? document.getElementById("chat-messages-" + channel + "-" + id) : null;
}

function inspect(kind: Kind, id: string | number): Sample {
    const items = new Map<HTMLElement, Box>();
    const host = kind === "edit" ? row(String(id)) : composer();
    if (!host) return { items };
    const holder = kind === "upload" ? host.querySelector<HTMLElement>(tray) : host;
    if (!holder) return { items, anchor: box(host) };
    const selector = kind === "upload" ? cards : kind === "reply" ? reply : ops;
    for (const el of holder.querySelectorAll<HTMLElement>(selector)) {
        const rect = box(el);
        if (rect) items.set(el, rect);
        if (items.size >= 12) break;
    }
    return { items, box: kind === "upload" ? box(holder) : items.values().next().value,
        anchor: box(host), scroll: kind === "upload" ? holder.scrollLeft : undefined };
}

function stopJob(kind: Kind) {
    const job = jobs.get(kind);
    if (!job) return;
    job.observer.disconnect(); clearTimeout(job.timer);
    if (job.raf !== undefined) cancelAnimationFrame(job.raf);
    jobs.delete(kind);
}

function stopEffects(kind?: Kind) {
    for (const [effect, f] of effects) if (!kind || f.kind === kind) {
        effects.delete(effect); f.guard?.disconnect(); effect.cancel(); if (f.shell) f.node.remove();
    }
}

function reset() {
    for (const kind of jobs.keys()) stopJob(kind);
    stopEffects(); previous.clear();
}

function play(el: HTMLElement | null | undefined, kind: Kind, frames: Keyframe[], base: number, delay = 0, shell = false) {
    if (!el || (shell ? !el.isConnected : !box(el)) || el.matches(protectedNode) || el.querySelector(protectedNode)
        || getComputedStyle(el).translate !== "none" || el.getAnimations().length) { if (shell) el?.remove(); return; }
    try {
        const a = el.animate(frames, { duration: getMotionDuration(base), delay: getMotionDuration(delay), easing, fill: "backwards" });
        // File metadata can mount first and a real player one paint later. Yield before that player's next paint.
        const guard = kind === "upload" && el.matches(cards) ? new MutationObserver(records => {
            if (records.some(r => [...r.addedNodes].some(n => n instanceof Element && (n.matches(protectedNode) || n.querySelector(protectedNode))))) a.cancel();
        }) : undefined;
        guard?.observe(el, { childList: true, subtree: true });
        effects.set(a, { kind, node: el, shell, guard });
        const finish = () => { effects.delete(a); guard?.disconnect(); if (shell) el.remove(); };
        void a.finished.then(finish, finish);
    } catch { if (shell) el.remove(); }
}

function enter(el: HTMLElement, kind: Kind, y: number, order: number) {
    const opacity = Number(getComputedStyle(el).opacity);
    if (!Number.isFinite(opacity) || opacity < .1) return;
    play(el, kind, [{ translate: "0 " + y + "px", opacity: opacity * .74 }, { translate: "0 0", opacity }], kind === "upload" ? 305 : 245, order * 12);
}

function seam(kind: Kind, b: Box | undefined, tail = false) {
    if (!b || b.w < 18 || b.h < 4 || b.y < 0 || b.y + b.h > innerHeight + 4) return;
    // A three-pixel seam, not a ghost of the old text/file. It cannot cover or intercept the editor.
    const shell = document.createElement("span");
    shell.setAttribute("aria-hidden", "true");
    shell.inert = true;
    const width = Math.min(b.w - 8, kind === "upload" ? 112 : 150);
    Object.assign(shell.style, { position: "fixed", left: b.x + Math.min(7, b.w / 8) + "px", top: b.y + (tail ? b.h - 4 : 2) + "px",
        width: width + "px", height: "3px", borderRadius: "3px", pointerEvents: "none", zIndex: "2",
        background: "var(--border-strong, var(--interactive-normal, #8791a0))", transformOrigin: "0 50%" });
    document.body.append(shell);
    play(shell, kind, [{ opacity: .43, scale: "1 1", translate: "0 0" }, { opacity: 0, scale: ".16 1", translate: "0 3px" }], 180, 0, true);
}

function aligned(a?: Box, b?: Box) {
    return !!a && !!b && Math.abs(a.x - b.x) < 6 && Math.abs(a.w - b.w) < 8;
}

function paint(job: Job) {
    if (jobs.get(job.kind) !== job) return;
    const k = job.kind, value = keys[k];
    if (reduced() || job.channel !== channel || locationId() !== channel) { stopJob(k); return; }
    const now = inspect(k, value || job.prev);
    const old = job.before;
    if (k === "upload") {
        const host = composer(), list = host?.querySelector<HTMLElement>(tray);
        const count = list?.querySelectorAll(cards).length ?? 0;
        // A store notification can precede one or several React commits. Only decorate a committed count.
        if (!host || count !== value) return;
        stopJob(k);
        let order = 0;
        for (const [el, at] of now.items) {
            const from = old.items.get(el);
            if (!from) {
                if (order < 4) {
                    if (el.querySelector(protectedNode)) seam(k, at); else enter(el, k, 10, order);
                    order++;
                }
            } else if (old.scroll === now.scroll && aligned(old.anchor, now.anchor) && order < 5) {
                const dx = from.x - at.x;
                if (Math.abs(dx) >= 3 && Math.abs(dx) < 360 && !el.querySelector(protectedNode)) {
                    play(el, k, [{ translate: dx + "px 0" }, { translate: "0 0" }], 255); order++;
                }
            }
        }
        if (Number(value) < Number(job.prev)) {
            const at = [...old.items].find(([el]) => !now.items.has(el))?.[1];
            if (aligned(old.anchor, now.anchor)) seam(k, at ?? old.box, true);
            play(host.querySelector(".attachWrapper_7TM4SO"), k, [{ translate: "0 -4px" }, { translate: "0 0" }], 215);
        }
    } else {
        if (!!value !== (now.items.size > 0)) return;
        stopJob(k);
        if (value) {
            // Inline edit can render two children for one action strip: decorate at most one visible native row.
            const el = now.items.keys().next().value;
            if (el) enter(el, k, k === "edit" ? -5 : 8, 0);
        } else if (aligned(old.anchor, now.anchor)) {
            seam(k, old.box, true);
            if (k === "reply") play(composer()?.querySelector(".attachWrapper_7TM4SO"), k,
                [{ translate: "0 -4px" }, { translate: "0 0" }], 210);
        }
    }
    if (value) previous.set(k, now); else previous.delete(k);
}

function queue(job: Job) {
    if (job.raf !== undefined || jobs.get(job.kind) !== job) return;
    job.raf = requestAnimationFrame(() => { job.raf = undefined; paint(job); });
}

function changed(kind: Kind) {
    syncRoute();
    const old = keys[kind];
    const value = read(kind);
    if (old === value) return; // especially: native editing draft store emits on every keystroke.
    if (kind === "upload") keys.upload = Number(value); else keys[kind] = String(value);
    const superseded = jobs.get(kind);
    const inherited = superseded?.before;
    stopJob(kind);
    if (!channel || reduced()) { stopEffects(kind); previous.delete(kind); return; }
    // Prefer the last committed sample; React can already have removed the DOM when its store notifies.
    const before = inherited ?? previous.get(kind) ?? inspect(kind, old);
    if (!old && !inherited) before.items.clear(); // React may have inserted the very first card ahead of its store callback.
    if (!inherited) for (const [effect, f] of effects) {
        if (f.kind !== kind || f.shell || !before.items.has(f.node) || effect.playState === "finished") continue;
        const seen = box(f.node);
        if (seen) before.items.set(f.node, seen); // interrupt from the in-flight location, not the untouched endpoint
    }
    stopEffects(kind);
    const scope = kind === "edit" ? row(String(value || old)) : composer();
    const host = scope?.closest(".chat_z_gUBg, .chat_UU236g") ?? document.getElementById("app-mount");
    if (!host) return;
    const job: Job = { kind, channel, prev: superseded?.prev ?? old, before, observer: new MutationObserver(records => {
        if (records.some(r => !(r.target instanceof Element) || !r.target.closest("[contenteditable=true]"))) queue(job);
    }), timer: window.setTimeout(() => stopJob(kind), 580) };
    jobs.set(kind, job);
    // Not a general chat/typing observer: armed only for a native accessory state transition, then disconnected.
    job.observer.observe(host, { subtree: true, childList: true });
    queue(job);
}

function syncRoute() {
    const next = locationId();
    if (next === channel) return;
    reset(); channel = next;
    keys = { reply: String(read("reply")), edit: String(read("edit")), upload: Number(read("upload")) };
}

function onReply() { changed("reply"); }
function onEdit() { changed("edit"); }
function onUpload() { changed("upload"); }
function onPreference() { if (reduced()) reset(); }
function onComposition(e: CompositionEvent) {
    if (!(e.target instanceof Element) || !e.target.closest("[contenteditable=true]")) return;
    composing = e.type === "compositionstart";
    if (composing) reset();
}
function onScroll() {
    if (!effects.size) return;
    for (const [a, f] of effects) if (f.shell) { a.cancel(); f.node.remove(); effects.delete(a); }
}

export function startComposerMotion() {
    if (active) return;
    active = matchMedia("(prefers-reduced-motion: reduce)");
    syncRoute();
    nav = (window as unknown as { navigation?: EventTarget; }).navigation;
    nav?.addEventListener("currententrychange", syncRoute);
    window.addEventListener("popstate", syncRoute);
    window.addEventListener("resize", onScroll);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("compositionstart", onComposition, true);
    document.addEventListener("compositionend", onComposition, true);
    document.addEventListener("visibilitychange", onPreference);
    active.addEventListener("change", onPreference);
    SelectedChannelStore?.addChangeListener(syncRoute);
    AccessibilityStore?.addChangeListener(onPreference);
    PendingReplyStore?.addChangeListener(onReply);
    EditMessageStore?.addChangeListener(onEdit);
    UploadAttachmentStore?.addChangeListener(onUpload);
}

export function stopComposerMotion() {
    nav?.removeEventListener("currententrychange", syncRoute); nav = undefined;
    window.removeEventListener("popstate", syncRoute);
    window.removeEventListener("resize", onScroll);
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("compositionstart", onComposition, true);
    document.removeEventListener("compositionend", onComposition, true);
    document.removeEventListener("visibilitychange", onPreference);
    active?.removeEventListener("change", onPreference);
    SelectedChannelStore?.removeChangeListener(syncRoute);
    AccessibilityStore?.removeChangeListener(onPreference);
    PendingReplyStore?.removeChangeListener(onReply);
    EditMessageStore?.removeChangeListener(onEdit);
    UploadAttachmentStore?.removeChangeListener(onUpload);
    active = undefined; channel = ""; composing = false;
    reset();
}
