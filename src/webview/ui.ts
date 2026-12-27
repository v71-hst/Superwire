/**
 * The UI kit. Screens are built from these parts so they look and behave the same.
 *
 * A screen in one breath:
 *
 *   export const createProblem: CreateView = (ctx) =>
 *     liveView(ctx, () => [
 *       panel({ back: ctx, title: "Pets", subtitle: "Pets follow you." },
 *         group("Connected to", [row({ lead: "coins", title: "Coins", onOpen: () => ctx.go(...) })])),
 *       sheet({ title: "Rules" }, table({ ... }, [...])),
 *     ]);
 *
 * Things worth knowing:
 * - liveView draws again on every state change. It keeps focus, scroll and half-typed text, as long as
 *   the same controls are drawn in the same order. Keep choices (what is selected, what is open) in
 *   variables of your screen and call view.redraw() after changing them.
 * - An onClick that returns a promise shows the button as busy and turns a failure into a toast, so
 *   `onClick: () => ctx.act(...)` is all a simple action needs.
 * - Text only ever goes in as text. Nothing in here parses HTML.
 * - The colours, type and spacing live in styles.css. Helper classes for layout: stack, stack-s, stack-l,
 *   cluster, between, grow, indent, push, and muted, small, strong, strike, prose.
 *   A screen that needs its own CSS can call addStyles() once at the top of its file.
 */

import type { PanelContext, View } from "../shared/protocol";
import type { Id, Problem, Trackable } from "../shared/types";
import { iconPath } from "./icons";
import { buildText, markText, offText, type MarkKind } from "./text";

// ---------- Elements ----------

export type Child = Node | string | number | null | undefined | false | readonly Child[];

type Special = "style" | "children" | "innerHTML" | "outerHTML" | "className" | "dataset" | "textContent" | "innerText" | "role";
export type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], Special>> & {
  class?: string;
  /** CSS properties, including custom ones such as "--columns". */
  style?: Record<string, string>;
  role?: string;
  /** Names a control so focus and typed text survive a redraw. The kit's own controls use their label. */
  key?: string;
  [attribute: `data-${string}` | `aria-${string}`]: string | number | boolean | undefined;
};

/** Makes an element. Strings become text nodes, so plan text is always safe here. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props<K> | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined) continue;
    if (name === "class") node.className = String(value);
    else if (name === "key") node.dataset["key"] = String(value);
    else if (name === "style") for (const [property, v] of Object.entries(value as Record<string, string>)) node.style.setProperty(property, v);
    else if (name === "role" || name.startsWith("data-") || name.startsWith("aria-")) node.setAttribute(name, String(value));
    else (node as unknown as Record<string, unknown>)[name] = value;
  }
  add(node, children);
  return node;
}

function add(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (child instanceof Node) parent.appendChild(child);
    else if (Array.isArray(child)) add(parent, child as readonly Child[]);
    else parent.appendChild(document.createTextNode(String(child)));
  }
}

const classes = (...names: (string | false | undefined)[]): string => names.filter(Boolean).join(" ");

/** Adds CSS that only one screen needs. Call it once, at the top level of the file. Does nothing in a test without a page. */
export function addStyles(css: string): void {
  if (typeof document === "undefined") return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

/** A Lucide icon. A name we do not have becomes a plain box. Decorative, so always put words nearby. */
export function icon(name: string, size: "normal" | "small" = "normal"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", size === "small" ? "icon icon-s" : "icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", iconPath(name));
  svg.append(path);
  return svg;
}

// ---------- Screens ----------

export interface LiveView extends View {
  /** Draws again now. Call it after changing one of your screen's own variables. */
  redraw(): void;
}

/**
 * A View that draws itself again whenever the plan or route changes.
 * Return null from draw when the thing you show has left the plan: the last picture stays up for the
 * moment it takes main.ts to move the person on.
 */
export function liveView(ctx: PanelContext, draw: () => Child): LiveView {
  const element = el("div", { class: "screen entering" });
  element.addEventListener("animationend", (event) => {
    if ((event.target as Element).parentElement === element) element.classList.remove("entering");
  });
  const redraw = (): void => {
    let next: Child;
    try {
      next = draw();
    } catch (error) {
      console.error(error);
      next = panel({ title: "This page could not be shown", compact: true, back: ctx },
        el("p", { class: "indent prose muted" }, "Nothing in your plan has changed. Go back and open it again."));
    }
    if (next === null || next === undefined || next === false) return;
    replaceKeeping(element, next);
  };
  redraw();
  const stop = ctx.onChange(redraw);
  return { element, redraw, dispose: stop };
}

/** Swaps the children of host, but keeps focus, scroll positions and text that is still being typed. */
export function replaceKeeping(host: HTMLElement, ...children: Child[]): void {
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && host.contains(active) ? address(host, active) : null;
  const selection = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? selectionOf(active) : null;
  const scrolls = [...host.querySelectorAll<HTMLElement>("[data-scroll]")].map((n) => ({ at: address(host, n), top: n.scrollTop }));
  const typed = [...host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[data-key]:not([type=radio],[type=checkbox]), textarea[data-key]")]
    .filter((n) => n.value !== n.defaultValue)
    .map((n) => ({ at: address(host, n), value: n.value, from: n.defaultValue }));

  const next = document.createDocumentFragment();
  add(next, children);
  host.replaceChildren(next);

  for (const { at, value, from } of typed) {
    const node = locate(host, at);
    // If the screen now draws a different starting text, that newer text wins.
    if ((node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) && node.defaultValue === from) node.value = value;
  }
  for (const { at, top } of scrolls) {
    const node = locate(host, at);
    if (node) node.scrollTop = top;
  }
  if (focused) {
    const node = locate(host, focused);
    node?.focus({ preventScroll: true });
    if (selection && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)) node.setSelectionRange(...selection);
  }
}

interface Address { key: string; nth: number }

const withKey = (host: HTMLElement, key: string): HTMLElement[] => [...host.querySelectorAll<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)];

/** Where a control sits: its key, and which one of those it is when several share a key. */
export function address(host: HTMLElement, node: HTMLElement): Address | null {
  const key = node.dataset["key"];
  return key === undefined ? null : { key, nth: withKey(host, key).indexOf(node) };
}
export function locate(host: HTMLElement, at: Address | null): HTMLElement | undefined {
  return at ? withKey(host, at.key)[at.nth] : undefined;
}

function selectionOf(input: HTMLInputElement | HTMLTextAreaElement): [number, number] | null {
  // Some input types have no selection and report null.
  return input.selectionStart === null || input.selectionEnd === null ? null : [input.selectionStart, input.selectionEnd];
}

export interface PanelOptions {
  title: string;
  /** Small line above the title, such as the game's name. */
  eyebrow?: string;
  /** Shown above the title, usually problemMark(...). */
  mark?: Child;
  subtitle?: Child;
  /** Pass ctx to show Back. */
  back?: Pick<PanelContext, "back">;
  /** Shown at the top right, usually an iconButton that opens a menu. */
  actions?: Child;
  /** Pinned to the bottom, such as the "Next" row or the main buttons. */
  foot?: Child;
  /** "quiet" is small grey text without a line above it. */
  footStyle?: "bar" | "quiet";
  /** Crosses the title out, for removed things. */
  strike?: boolean;
  /** As tall as its content instead of the full tab. */
  compact?: boolean;
  /** Centred over the whole tab, for the first run. */
  centre?: boolean;
}

/** The 360 px glass panel on the left. Every screen has exactly one. Children stack with even gaps. */
export function panel(options: PanelOptions, ...children: Child[]): HTMLElement {
  const { back, actions, foot } = options;
  return el("section", { class: classes("panel", options.compact && "compact", options.centre && "centre"), "aria-label": options.title },
    el("header", { class: "panel-head" },
      (back || actions) && el("div", { class: "panel-top" }, back ? backButton(back) : el("span"), actions),
      options.eyebrow && el("p", { class: "eyebrow" }, options.eyebrow),
      options.mark,
      // Focus lands here on a new page. The key keeps it here when the page is drawn again.
      el("h1", { class: classes("title", options.strike && "strike"), tabIndex: -1, key: "title" }, options.title),
      options.subtitle && el("div", { class: "subtitle" }, options.subtitle)),
    el("div", { class: "panel-body", "data-scroll": true, key: "panel-body" }, children),
    foot && el("footer", { class: classes("panel-foot", options.footStyle === "quiet" && "quiet") }, foot));
}

export interface SheetOptions {
  /** Read out for the sheet. Also shown at the top unless hideTitle is set. */
  title: string;
  hideTitle?: boolean;
  actions?: Child;
  /** No glass behind it, so its cards sit straight on the dotted canvas. */
  clear?: boolean;
}

/** The wide glass sheet to the right of the panel. Showing one hides the map. */
export function sheet(options: SheetOptions, ...children: Child[]): HTMLElement {
  return el("section", { class: classes("sheet", options.clear && "clear"), "aria-label": options.title },
    (!options.hideTitle || options.actions) && el("header", { class: "sheet-head" },
      options.hideTitle ? el("span") : el("h2", { class: "sheet-title" }, options.title), options.actions),
    el("div", { class: "sheet-body", "data-scroll": true, key: "sheet-body" }, children));
}

/** Floats something over the map, clear of the panel. The legend goes top-left, the search top-right. */
export function floater(place: "top-left" | "top-right" | "bottom-right", ...children: Child[]): HTMLElement {
  return el("div", { class: `floater floater-${place}` }, children);
}

// ---------- Buttons ----------

type Click = (event: MouseEvent) => unknown;

export interface ButtonOptions {
  /** primary: the one main thing on the screen. plain: everything else. quiet: no background. link: blue text. */
  kind?: "primary" | "plain" | "quiet" | "link";
  icon?: string;
  /** Fills the width. */
  wide?: boolean;
  small?: boolean;
  disabled?: boolean;
  /** Why it is disabled, or more detail. Shown on hover. */
  hint?: string;
  key?: string;
  /** Submits the form it is in instead of running a click. */
  submit?: boolean;
}

/** A button. If onClick returns a promise it is busy until that settles, and a failure shows as a toast. */
export function button(label: string, onClick: Click | null, options: ButtonOptions = {}): HTMLButtonElement {
  const { kind = "plain" } = options;
  const node = el("button", {
    type: options.submit ? "submit" : "button",
    class: classes("button", `button-${kind}`, options.wide && "wide", options.small && "small"),
    key: options.key ?? label,
  }, options.icon && icon(options.icon, "small"), el("span", null, label));
  return pressable(node, onClick, options);
}

/** A round button with only an icon. The label is read out and shown on hover. */
export function iconButton(name: string, label: string, onClick: Click, options: Pick<ButtonOptions, "disabled" | "hint" | "key"> = {}): HTMLButtonElement {
  const node = el("button", { type: "button", class: "icon-button", "aria-label": label, title: label, key: options.key ?? label }, icon(name));
  return pressable(node, onClick, options);
}

function pressable(node: HTMLButtonElement, onClick: Click | null, options: Pick<ButtonOptions, "disabled" | "hint">): HTMLButtonElement {
  // aria-disabled keeps the button reachable by Tab, so its hint can still be found.
  if (options.disabled) node.setAttribute("aria-disabled", "true");
  if (options.hint) node.title = options.hint;
  node.addEventListener("click", (event) => {
    if (options.disabled || node.getAttribute("aria-busy") === "true") return void event.preventDefault();
    const work = onClick?.(event);
    if (work instanceof Promise) void busy(node, work);
  });
  return node;
}

/** Shows a button as busy while work runs. Resolves to false after a failure, which is shown as a toast. */
export async function busy(node: HTMLButtonElement, work: Promise<unknown>): Promise<boolean> {
  const spinner = icon("loader-circle", "small");
  spinner.classList.add("spinner");
  const still = node.querySelector<SVGElement>(":scope > .icon");
  node.setAttribute("aria-busy", "true");
  // Quick actions finish before a spinner would be anything but a flicker.
  const timer = setTimeout(() => (still ? still.replaceWith(spinner) : node.prepend(spinner)), 250);
  try {
    await work;
    return true;
  } catch (error) {
    toast(messageOf(error), { kind: "error" });
    return false;
  } finally {
    clearTimeout(timer);
    if (still && spinner.isConnected) spinner.replaceWith(still);
    else spinner.remove();
    node.removeAttribute("aria-busy");
  }
}

export const messageOf = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : "That did not work. Try again.";

/** Back, as it looks at the top of every panel. panel({ back: ctx }) adds it for you. */
export function backButton(ctx: Pick<PanelContext, "back">): HTMLButtonElement {
  return button("Back", () => ctx.back(), { kind: "link", icon: "chevron-left" });
}

/** Buttons side by side, sharing the width. */
export const buttons = (...children: Child[]): HTMLElement => el("div", { class: "buttons" }, children);

/** An on/off pill, such as a filter in the legend. */
export function toggle(options: { label: string; lead?: Child; on: boolean; onChange(on: boolean): void }): HTMLButtonElement {
  return el("button", {
    type: "button", class: "toggle", "aria-pressed": options.on, key: options.label,
    onclick: () => options.onChange(!options.on),
  }, options.lead && el("span", { "aria-hidden": true }, options.lead), options.label);
}

// ---------- Marks and build states ----------

/**
 * A mark. With a number it is a problem's badge. Without one it stands for the kind, as in the legend, the
 * mark menu and notes: "!" for Contradicts and "?" for Look into.
 * Pass onOpen to make it a link: every problem number should be one. problemMark does this for you.
 */
export function mark(kind: MarkKind, no?: number, onOpen?: () => void): HTMLElement {
  const isProblem = kind === "contradicts" || kind === "look_into";
  const label = isProblem && no !== undefined ? `${markText[kind]}, problem ${no}` : markText[kind];
  const shape = el("span", { class: classes("mark", `mark-${kind}`, no === undefined && "mark-s"), role: "img", "aria-label": label, title: label },
    kind === "valid" ? icon("check") : isProblem && (no ?? (kind === "contradicts" ? "!" : "?")));
  if (!onOpen) return shape;
  shape.setAttribute("aria-hidden", "true");
  return el("button", { type: "button", class: "mark-button", "aria-label": `Open problem ${no}`, key: `mark-${no}`, onclick: onOpen }, shape);
}

/** A problem's number, linked to the problem. */
export function problemMark(ctx: PanelContext, problem: Problem): HTMLElement {
  return mark(problem.kind, problem.no, () => ctx.go({ at: "problem", problem: problem.id }));
}

/** A problem's number with a few coloured words, for use under a rule. */
export function problemLink(ctx: PanelContext, problem: Problem, words = problem.title): HTMLButtonElement {
  return el("button", {
    type: "button", class: `problem-link ${problem.kind}`, key: `problem-${problem.no}`,
    onclick: () => ctx.go({ at: "problem", problem: problem.id }),
  }, mark(problem.kind, problem.no), el("span", null, words), icon("chevron-right", "small"));
}

/** The build state of a rule or wire in words, or why it is off limits. */
export function buildState(item: Trackable): HTMLElement {
  if (item.status !== "active") {
    return el("div", { class: "build" }, icon(item.status === "on_hold" ? "pause" : "ban", "small"),
      el("div", null,
        el("div", { class: "build-label" }, offText(item)),
        item.statusNote && el("div", { class: "build-detail" }, item.statusNote.reason)));
  }
  const { label, detail } = buildText(item);
  return el("div", { class: "build" }, el("div", null,
    el("div", { class: "build-label" }, label),
    detail && el("div", { class: "build-detail" }, detail)));
}

// ---------- Lists ----------

export interface RowOptions {
  title: string;
  detail?: Child;
  /** An icon name, or an element such as mark(...). */
  lead?: string | Node;
  /** Makes the whole row a button with a chevron. */
  onOpen?: () => void;
  /** Shown at the end instead of the chevron. Only put buttons here when the row has no onOpen. */
  trail?: Child;
  /** Crosses the title out, for removed things. */
  strike?: boolean;
  /** Greys the row, for things on hold. */
  dim?: boolean;
  key?: string;
}

export function row(options: RowOptions): HTMLElement {
  const { onOpen, lead, detail, trail } = options;
  const parts: Child[] = [
    lead !== undefined && el("span", { class: "row-lead" }, typeof lead === "string" ? icon(lead) : lead),
    el("span", { class: "row-text" },
      el("span", { class: "row-title" }, options.title),
      detail !== undefined && detail !== "" && el("span", { class: "row-detail" }, detail)),
    trail ?? (onOpen && icon("chevron-right", "small")),
  ];
  const name = classes("row", options.strike && "strike-title", options.dim && "dim");
  return onOpen
    ? el("button", { type: "button", class: name, key: options.key ?? `row ${options.title}`, onclick: () => onOpen() }, parts)
    : el("div", { class: name }, parts);
}

/** A titled set of rows. Returns null when there are no rows, so an empty group simply is not there. */
export function group(title: string, rows: Child[], action?: Child): HTMLElement | null {
  const shown = rows.filter((r) => r !== null && r !== undefined && r !== false);
  if (shown.length === 0) return null;
  return el("section", { class: "group", "aria-label": title },
    el("div", { class: "group-head" }, el("h2", { class: "section-title" }, title), action),
    el("div", { class: "group-rows" }, shown));
}

/** A titled part of a panel that is not a list of rows. */
export function section(title: string, ...children: Child[]): HTMLElement {
  return el("section", { class: "group", "aria-label": title },
    el("div", { class: "group-head" }, el("h2", { class: "section-title" }, title)), children);
}

/** A quiet filled box, such as the two rules a problem compares. */
export const card = (...children: Child[]): HTMLElement => el("div", { class: "card" }, children);

/** "Pets says" above what it says. Set plain for longer reading text. */
export function quote(label: string, text: string, plain = false): HTMLElement {
  return el("div", null, el("div", { class: "quote-label" }, label), el("div", { class: classes("quote-text", plain && "plain") }, text));
}

/** One line of a checklist, ticked or not, with room for a button underneath. */
export function checkItem(done: boolean, title: string, detail?: string, ...more: Child[]): HTMLElement {
  return el("div", { class: classes("check-item", done && "done") }, icon(done ? "circle-check" : "circle"),
    el("div", null,
      el("span", { class: "row-title" }, title, el("span", { class: "visually-hidden" }, done ? " (done)" : " (not done)")),
      detail && el("span", { class: "row-detail" }, detail)),
    more.some(Boolean) && el("div", { class: "check-more" }, more));
}

/** A quiet notice inside a panel or sheet. */
export function callout(iconName: string, title: string, detail?: Child, ...more: Child[]): HTMLElement {
  return el("div", { class: "callout" }, icon(iconName), el("div", { class: "callout-text stack-s" },
    el("div", null, el("div", { class: "row-title" }, title), detail && el("div", { class: "row-detail" }, detail)), more));
}

/**
 * What went wrong and what to do about it. Always neutral, because red and amber only mean marks.
 * Say what is safe or unchanged, and put the way out in more: notice("unplug", "...", "...", button("Try again", ...)).
 */
export function notice(iconName: string, title: string, detail?: Child, ...more: Child[]): HTMLElement {
  return el("div", { class: "stack-s", role: "status" },
    el("div", { class: "callout notice" }, icon(iconName), el("div", { class: "callout-text" },
      el("div", { class: "row-title" }, title), detail && el("div", { class: "row-detail" }, detail))),
    more);
}

/** An on/off setting with a line of explanation. */
export function switchRow(options: { title: string; detail?: string; on: boolean; onChange(on: boolean): void }): HTMLButtonElement {
  return el("button", {
    type: "button", class: "switch-row", role: "switch", "aria-checked": options.on, key: options.title,
    onclick: () => options.onChange(!options.on),
  }, el("span", { class: "row-text" }, el("span", { class: "row-title" }, options.title), options.detail && el("span", { class: "row-detail" }, options.detail)),
  el("span", { class: "switch" }));
}

/** A few big answers side by side, such as the marks for an old note. hint is small, such as a shortcut key. */
export function tiles(label: string, items: { title: string; lead: string | Node; hint?: string; on?: boolean; onPick(): unknown }[]): HTMLElement {
  return el("div", { class: "tiles", role: "group", "aria-label": label }, items.map((item) => {
    const node = el("button", { type: "button", class: "tile", "aria-pressed": item.on ?? false, key: `tile ${item.title}` },
      el("span", { class: "tile-lead", "aria-hidden": true }, typeof item.lead === "string" ? icon(item.lead) : item.lead),
      el("span", { class: "small muted", "aria-hidden": true }, item.hint),
      el("span", { class: "tile-title" }, item.title));
    return pressable(node, () => item.onPick(), {});
  }));
}

/** "12 of 46 sorted" with a bar. */
export function progress(done: number, total: number, words: string): HTMLElement {
  return el("div", { class: "stack-s" }, el("div", { class: "small muted" }, `${done} of ${total} ${words}`),
    el("div", { class: "progress", "aria-hidden": true }, el("div", { style: { width: `${total === 0 ? 100 : (100 * done) / total}%` } })));
}

/** Grey stand-ins for rows that are still loading. */
export function placeholderRows(count: number): HTMLElement {
  return el("div", { class: "stack", role: "status", "aria-label": "Loading" }, Array.from({ length: count }, () => el("div", { class: "bone" }, el("i"))));
}

/** Grey stand-ins for the map's cards. Put it next to the panel. */
export function placeholderMap(): HTMLElement {
  return el("div", { class: "bones-map", "aria-hidden": true }, Array.from({ length: 9 }, () => el("div", { class: "bone bone-card" }, el("i"))));
}

/**
 * Rows in columns, for a sheet. In a narrow sheet each row stacks and every cell shows its column's name.
 * widths is a CSS grid-template-columns value, and defaults to equal columns.
 * An empty column name is for a narrow first column of marks.
 * Give a second table hideHead to line it up under the first.
 */
export function table(options: { label: string; columns: string[]; widths?: string; hideHead?: boolean }, rows: Child[][]): HTMLElement {
  const { label, columns, widths = `repeat(${columns.length}, minmax(0, 1fr))` } = options;
  return el("div", { class: "table", role: "table", "aria-label": label, style: { "--columns": widths } },
    !options.hideHead && el("div", { class: "table-row table-head", role: "row" }, columns.map((c) => el("div", { role: "columnheader" }, c || el("span", { class: "visually-hidden" }, "Mark")))),
    rows.map((cells) => el("div", { class: "table-row", role: "row" }, cells.map((cell, i) =>
      el("div", { class: "table-cell", role: "cell" }, columns[i] && el("div", { class: "table-cell-label" }, columns[i]), cell)))));
}

/** Text for a table cell: a strong first line and a quiet second one. */
export function cell(title: string, detail?: Child, options: { muted?: boolean; plain?: boolean; strike?: boolean } = {}): HTMLElement {
  return el("div", null,
    el("div", { class: classes(!options.plain && !options.muted && "strong", options.muted && "muted", options.strike && "strike", "prose") }, title),
    detail !== undefined && detail !== "" && el("div", { class: "build-detail" }, detail));
}

export interface PathStep {
  icon: string;
  title: string;
  detail: string;
  onOpen?: () => void;
  /** The line down to the next step. Leave it out of the last one. */
  next?: { label?: string; tone?: Problem["kind"]; notes?: Child[] };
}

/** Steps joined by lines, top to bottom, with problems branching off to the right. */
export function path(label: string, steps: PathStep[]): HTMLElement {
  return el("ol", { class: "path", "aria-label": label }, steps.map((step) => {
    const inside = [icon(step.icon), el("span", { class: "row-text" }, el("span", { class: "row-title" }, step.title), el("span", { class: "row-detail" }, step.detail))];
    const { onOpen, next } = step;
    return el("li", { style: { width: "100%" } },
      onOpen ? el("button", { type: "button", class: "path-card", key: `step ${step.title} ${step.detail}`, onclick: () => onOpen() }, inside) : el("div", { class: "path-card" }, inside),
      next && el("div", { class: classes("path-link", next.tone) }, el("span", { class: "path-line" }),
        next.label && el("span", { class: "path-label" }, next.label),
        next.notes && next.notes.length > 0 && el("div", { class: "path-notes" }, next.notes)));
  }));
}

/** For an empty list, a page with nothing on it, or an error. An error's text should say what to do. */
export function emptyState(options: { icon: string; title: string; text?: string; action?: Child }): HTMLElement {
  return el("div", { class: "empty" }, icon(options.icon), el("div", { class: "empty-title" }, options.title),
    options.text && el("p", { class: "empty-text" }, options.text), options.action);
}

// ---------- Fields ----------

let nextFieldId = 0;

export interface FieldOptions {
  label: string;
  value?: string;
  placeholder?: string;
  hint?: string;
  /** Several lines. Grows with its text. */
  multiline?: boolean;
  onInput?: (value: string) => void;
  /** Overrides the label as the key that keeps typed text through a redraw. */
  key?: string;
}
export interface Field {
  element: HTMLElement;
  input: HTMLInputElement | HTMLTextAreaElement;
  /** The text without spaces around it. */
  value(): string;
  /** Shows a message under the field, or clears it. Typing clears it too. */
  setError(message: string | null): void;
}

/** A labelled text field. To clear one after use, set input.value to "" before redrawing. */
export function field(options: FieldOptions): Field {
  const id = `field-${nextFieldId++}`;
  const shared = { id, class: "input", placeholder: options.placeholder ?? "", defaultValue: options.value ?? "", key: options.key ?? options.label };
  const input = options.multiline ? el("textarea", { ...shared, rows: 3 }) : el("input", { ...shared, type: "text", autocomplete: "off" as const });
  const error = el("div", { class: "field-error", id: `${id}-error`, role: "alert", hidden: true });
  const hint = options.hint ? el("div", { class: "field-hint", id: `${id}-hint` }, options.hint) : null;
  input.setAttribute("aria-describedby", classes(hint?.id, error.id));
  const setError = (message: string | null): void => {
    error.hidden = message === null;
    error.replaceChildren(...(message === null ? [] : [icon("circle-alert", "small"), el("span", null, message)]));
    if (message === null) input.removeAttribute("aria-invalid");
    else input.setAttribute("aria-invalid", "true");
  };
  input.addEventListener("input", () => {
    setError(null);
    options.onInput?.(input.value);
  });
  return {
    element: el("div", { class: "field" }, el("label", { class: "field-label", htmlFor: id }, options.label), input, hint, error),
    input, setError, value: () => input.value.trim(),
  };
}

/** A labelled drop-down. */
export function selectField<T extends string>(options: { label: string; options: readonly { value: T; label: string }[]; value: T; hint?: string; onChange?: (value: T) => void }): { element: HTMLElement; value(): T } {
  const id = `field-${nextFieldId++}`;
  const input = el("select", { id, class: "input", key: options.label }, options.options.map((o) => el("option", { value: o.value, selected: o.value === options.value }, o.label)));
  const value = (): T => input.value as T;
  input.addEventListener("change", () => options.onChange?.(value()));
  return {
    element: el("div", { class: "field" }, el("label", { class: "field-label", htmlFor: id }, options.label),
      el("div", { class: "select" }, input, icon("chevron-down", "small")),
      options.hint && el("div", { class: "field-hint" }, options.hint)),
    value,
  };
}

/** The "Find anything" pill. "/" focuses the first one on the page, from any screen. */
export function searchField(options: { label: string; value?: string; onInput(value: string): void }): { element: HTMLElement; input: HTMLInputElement } {
  const input = el("input", {
    type: "search", placeholder: options.label, "aria-label": options.label, title: "Press / to search", key: options.label,
    defaultValue: options.value ?? "", autocomplete: "off" as const, spellcheck: false, "data-search": true,
    oninput: () => options.onInput(input.value),
  });
  return { element: el("div", { class: "glass search", role: "search" }, icon("search"), input), input };
}

/** Pick one of a few answers. An item's icon replaces its empty circle, such as "pencil" for "Write my own answer". value is the chosen index, or null before the person has picked. */
export function choices(options: { label: string; items: { title: string; detail?: string; icon?: string }[]; value: number | null; onChange(index: number): void }): HTMLElement {
  const name = `choice-${nextFieldId++}`;
  return el("fieldset", { class: "choices" }, el("legend", { class: "section-title" }, options.label),
    options.items.map((item, i) => {
      const on = icon("circle-check"), off = icon(item.icon ?? "circle");
      on.classList.add("icon-on");
      off.classList.add("icon-off");
      return el("label", { class: "choice" },
        el("input", { type: "radio", name, checked: i === options.value, key: `${options.label} ${i}`, onchange: () => options.onChange(i) }), on, off,
        el("span", { class: "row-title" }, item.title), item.detail && el("span", { class: "row-detail" }, item.detail));
    }));
}

// ---------- Dialogs, menus and toasts ----------

export interface DialogOptions {
  title: string;
  text?: string;
  content?: Child;
  /** Says what will happen, such as "Remove pets". */
  confirm: string;
  /** Runs on confirm. The dialog stays open and shows the message if this fails. Return false to stay open. */
  run(): Promise<unknown> | unknown;
}

/** Asks something in the middle of the tab. Resolves to true once run has worked, or false if cancelled. */
export function dialog(options: DialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const id = `dialog-${nextFieldId++}`;
    const error = el("div", { class: "field-error", role: "alert", hidden: true });
    const confirm = button(options.confirm, null, { kind: "primary", submit: true });
    const cancel = button("Cancel", () => node.close());
    const submit = async (): Promise<void> => {
      if (confirm.getAttribute("aria-busy") === "true") return;
      confirm.setAttribute("aria-busy", "true");
      error.hidden = true;
      try {
        if ((await options.run()) === false) return;
        done = true;
        node.close();
      } catch (problem) {
        error.replaceChildren(icon("circle-alert", "small"), el("span", null, messageOf(problem)));
        error.hidden = false;
      } finally {
        confirm.removeAttribute("aria-busy");
      }
    };
    const form = el("form", {
      method: "dialog",
      onsubmit: (event: SubmitEvent) => { event.preventDefault(); void submit(); },
      onkeydown: (event: KeyboardEvent) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void submit(); },
    },
      el("div", null, el("h2", { class: "dialog-title", id }, options.title), options.text && el("p", { class: "dialog-text" }, options.text)),
      options.content, error,
      el("div", { class: "buttons end" }, cancel, confirm));
    const node = el("dialog", { class: "dialog", "aria-labelledby": id, onclose: () => { node.remove(); resolve(done); } }, form);
    document.body.append(node);
    node.showModal();
    (node.querySelector<HTMLElement>("input, textarea, select") ?? confirm).focus();
  });
}

/** Asks for a reason and will not go on without one. For removing, putting on hold and rejecting. */
export function reasonDialog(options: { title: string; text?: string; label?: string; placeholder?: string; confirm: string; run(reason: string): Promise<unknown> }): Promise<boolean> {
  const reason = field({ label: options.label ?? "Why?", multiline: true, ...(options.placeholder ? { placeholder: options.placeholder } : {}) });
  return dialog({
    title: options.title,
    ...(options.text ? { text: options.text } : {}),
    content: reason.element,
    confirm: options.confirm,
    run: () => {
      if (reason.value()) return options.run(reason.value());
      reason.setError("Write a short reason first. Claude and Codex will read it.");
      reason.input.focus();
      return false;
    },
  });
}

export interface MenuItem {
  label: string;
  /** An icon name, or an element such as mark(...). */
  icon?: string | Node;
  detail?: string;
  disabled?: boolean;
  /** Opens something more, so it shows a chevron. */
  more?: boolean;
  onPick(): unknown;
}

/** A small menu next to the control that opened it. "line" draws a divider. A failed pick shows as a toast. */
export function menu(anchor: HTMLElement, items: (MenuItem | "line")[], foot?: string): void {
  const node = el("div", { class: "menu", role: "menu" });
  const pick = (item: MenuItem) => (): void => {
    if (item.disabled) return;
    node.hidePopover();
    const work = item.onPick();
    if (work instanceof Promise) work.catch((error: unknown) => toast(messageOf(error), { kind: "error" }));
  };
  add(node, items.map((item) => item === "line"
    ? el("div", { class: "menu-line", role: "separator" })
    : el("button", { type: "button", class: "menu-item", role: "menuitem", tabIndex: -1, "aria-disabled": item.disabled || undefined, onclick: pick(item) },
      item.icon && el("span", { class: "row-lead", "aria-hidden": true }, typeof item.icon === "string" ? icon(item.icon) : item.icon),
      el("span", { class: "row-text" }, el("span", { class: "row-title" }, item.label), item.detail && el("span", { class: "row-detail" }, item.detail)),
      item.more && icon("chevron-right", "small"))));
  add(node, [foot && el("p", { class: "menu-foot" }, foot)]);
  const options = [...node.querySelectorAll<HTMLElement>(".menu-item")];
  node.addEventListener("keydown", (event) => {
    const at = options.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
    if (event.key === "Tab") node.hidePopover();
    if (to === undefined) return;
    event.preventDefault();
    options.at(to % options.length)?.focus();
  });
  anchor.setAttribute("aria-haspopup", "menu");
  float(anchor, node);
  options[0]?.focus();
}

/**
 * A small floating box with anything in it, such as a search for the other rule in a clash.
 * It closes on Escape or a click elsewhere, or through the function this returns.
 * To change what is inside, use replaceKeeping(content, ...) on your own element.
 */
export function popover(anchor: HTMLElement, label: string, content: HTMLElement): () => void {
  const node = el("div", { class: "menu popover", role: "dialog", "aria-label": label }, content);
  float(anchor, node);
  (node.querySelector<HTMLElement>("input, textarea, button") ?? node).focus();
  return () => { if (node.isConnected) node.hidePopover(); };
}

/** Shows node next to anchor until it is dismissed, then takes it off the page. */
function float(anchor: HTMLElement, node: HTMLElement): void {
  node.popover = "auto";
  node.addEventListener("toggle", (event) => {
    if (event.newState !== "closed") return;
    anchor.setAttribute("aria-expanded", "false");
    node.remove();
  });
  document.body.append(node);
  anchor.setAttribute("aria-expanded", "true");
  node.showPopover();
  place(node, anchor);
}

/** Under the anchor and lined up with its right edge, or above it when there is no room. */
function place(node: HTMLElement, anchor: HTMLElement): void {
  const at = anchor.getBoundingClientRect(), size = node.getBoundingClientRect(), edge = 12;
  const below = at.bottom + 6;
  const top = below + size.height > innerHeight - edge ? Math.max(edge, at.top - 6 - size.height) : below;
  const left = Math.min(Math.max(edge, at.right - size.width), innerWidth - edge - size.width);
  node.style.top = `${top}px`;
  node.style.left = `${left}px`;
}

/** A short message at the bottom right. Errors stay longer and are read out at once. */
export function toast(text: string, options: { kind?: "done" | "error"; action?: { label: string; onClick(): void } } = {}): void {
  const { kind = "done", action } = options;
  let host = document.querySelector(".toasts");
  if (!host) {
    host = el("div", { class: "toasts" });
    document.body.append(host);
  }
  const close = (): void => node.remove();
  const node: HTMLElement = el("div", { class: classes("toast", kind), role: kind === "error" ? "alert" : "status" },
    icon(kind === "error" ? "circle-alert" : "circle-check"), el("div", { class: "toast-text" }, text),
    action && button(action.label, () => { close(); action.onClick(); }, { kind: "link" }),
    iconButton("x", "Dismiss", close));
  host.append(node);
  while (host.children.length > 3) host.firstElementChild?.remove();
  // It never closes under the pointer or while the keyboard is on one of its buttons.
  const using = { pointer: false, keyboard: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (change: Partial<typeof using> = {}): void => {
    Object.assign(using, change);
    clearTimeout(timer);
    if (!using.pointer && !using.keyboard) timer = setTimeout(close, kind === "error" ? 12_000 : 5_000);
  };
  node.addEventListener("pointerenter", () => wait({ pointer: true }));
  node.addEventListener("pointerleave", () => wait({ pointer: false }));
  node.addEventListener("focusin", () => wait({ keyboard: true }));
  node.addEventListener("focusout", () => wait({ keyboard: false }));
  wait();
}

// ---------- The map, for screens that steer it ----------

export interface MapControls {
  /** Shows the whole plan. */
  fit(): void;
  /** Moves the map so these systems are in view. */
  focus(systems: Id[]): void;
}

let controls: MapControls | null = null;
let filter: MarkKind | null = null;
const filterListeners = new Set<() => void>();

/** What a screen can ask of the map. main.ts connects it once the map has loaded; until then nothing happens. */
export const mapView = {
  fit: (): void => controls?.fit(),
  focus: (systems: Id[]): void => controls?.focus(systems),
  /**
   * Only systems with this mark stay bright. null shows everything. It outlives the screen that
   * set it, so keep its control on show while it is on, even when nothing matches any more.
   */
  filter: (): MarkKind | null => filter,
  setFilter(next: MarkKind | null): void {
    filter = next;
    for (const listener of filterListeners) listener();
  },
  onFilter(listener: () => void): () => void {
    filterListeners.add(listener);
    return () => filterListeners.delete(listener);
  },
  /** Only for main.ts. */
  connect(next: MapControls | null): void { controls = next; },
};
