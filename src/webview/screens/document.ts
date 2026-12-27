import { newSectionId, normalise, slug, usedIds } from "../../core/changes";
import { blockText, parseWriting, plainWriting } from "../../core/writing";
import type { CreateView, HumanAction, PanelContext } from "../../shared/protocol";
import type { DocSection, Id, Plan, SectionWords, System } from "../../shared/types";
import { buildText, capital, count, documentNews, findSystem, listOf, markOf, offText, openProblems, problemsAbout, systemName, systemRoute, ago } from "../text";
import {
  addStyles, button, buttons, card, dialog, el, field, group, icon, iconButton, mark, menu, messageOf, notice, panel, popover, problemMark, replaceKeeping, row, switchRow, toast,
  type Child, type MenuItem,
} from "../ui";
import { caretBlock, drawBlocks, writingField, type WritingField } from "./docField";
import { editGame } from "./mapPanel";
import { focusOn, short } from "./markMenu";
import css from "./document.css";

addStyles(css);

type Size = "small" | "normal" | "large";
const SIZES: Record<Size, { label: string; px: number }> = { small: { label: "Small", px: 15 }, normal: { label: "Normal", px: 17 }, large: { label: "Large", px: 20 } };

/** How long to wait after the last key before saving, and at most while someone keeps typing. */
const PAUSE_MS = 600, LONGEST_MS = 3_000;
/** How many systems without a section are listed before the rest are offered. */
const FEW = 3;

/** Outlives the screen, so a visit to a problem comes back to the same page. How it looks is also kept for next time. */
const kept = { writing: false, allMissing: false, ...readLook() };

function readLook(): { size: Size; rules: boolean } {
  try {
    const saved = JSON.parse(localStorage.getItem("superwire.document") ?? "{}") as { size?: string; rules?: boolean };
    return { size: saved.size === "small" || saved.size === "large" ? saved.size : "normal", rules: saved.rules !== false };
  } catch {
    return { size: "normal", rules: true };
  }
}
function saveLook(): void {
  try {
    localStorage.setItem("superwire.document", JSON.stringify({ size: kept.size, rules: kept.rules }));
  } catch {
    // Without storage the choice lasts until this tab is closed.
  }
}

/** What the last save came to. */
type Saving = { at: "idle" } | { at: "saving" } | { at: "saved"; when: string } | { at: "failed"; why: string };

/** The game document: its contents on the left, and the page to read or write on the right. */
export const createDocument: CreateView = (ctx) => {
  const route = ctx.route();
  const element = el("div", { class: "screen entering" });
  element.addEventListener("animationend", (event) => { if ((event.target as Element).closest(".screen > *, .doc-half > *") === event.target) element.classList.remove("entering"); });
  const left = el("div", { class: "doc-half" }), right = el("div", { class: "doc-half" });
  const pill = button("Make it a rule", null, { kind: "primary", icon: "plus" });
  pill.classList.add("doc-pill");
  pill.hidden = true;

  let page: Page | null = null;
  let saving: Saving = { at: "idle" };
  let failure: string | null = null;
  /** The section that is being read, for the contents. */
  let here: Id | null = null;
  let disposed = false;
  /**
   * While the pointer is down nothing is drawn again. Leaving a field saves it, and a button that is replaced between
   * pressing and letting go is never clicked.
   */
  let pressing = false, drawLater = false;

  const plan = (): Plan => ctx.state().plan!;
  const doc: Doc = {
    ctx, plan,
    drawPanel() {
      if (pressing) drawLater = true;
      else if (page && !disposed) replaceKeeping(left, contents());
    },
    saved(next) {
      saving = next;
      doc.drawPanel();
    },
    show: (id) => jump(id),
    setWriting(on) {
      if (kept.writing === on) return;
      kept.writing = on;
      const top = here;
      open();
      if (top) jump(top, false);
      doc.drawPanel();
    },
  };

  function draw(): void {
    if (disposed || !ctx.state().plan) return;
    if (pressing) {
      drawLater = true;
      return;
    }
    if (plan().sections.length === 0) {
      page?.dispose();
      page = null;
      pill.hidden = true;
      return replaceKeeping(element, start());
    }
    if (!page) {
      element.replaceChildren(left, right, pill);
      open();
    } else page.update();
    doc.drawPanel();
  }

  function open(): void {
    page?.dispose();
    hidePill();
    page = kept.writing ? writePage(doc) : readPage(doc);
    right.replaceChildren(sheetOf(doc, page));
    follow();
  }

  // ---------- Before there is a document ----------

  function start(): HTMLElement {
    const begin = (action: HumanAction, writing: boolean) => async (): Promise<void> => {
      if (element.dataset["busy"]) return;
      element.dataset["busy"] = "true";
      failure = null;
      kept.writing = writing;
      try {
        const note = await ctx.act(action);
        if (note) toast(note);
        if (writing) element.querySelector<HTMLElement>(".doc-writing")?.focus();
      } catch (error) {
        failure = messageOf(error);
        draw();
      } finally {
        delete element.dataset["busy"];
      }
    };
    const systems = plan().systems.some((s) => s.status === "active");
    return panel({
      centre: true, back: ctx, title: "Write your game document",
      subtitle: "One place to write your whole game down and read it back. Claude and Codex read it before they build.",
    },
      failure && notice("circle-alert", "Your document was not started", failure),
      group("How do you want to start?", [
        systems && row({ lead: "waypoints", title: "Start from your plan", detail: "Every system gets a section with its rules in it", onOpen: () => void begin({ do: "startDocument", from: "plan" }, false)() }),
        row({ lead: "file-text", title: "Open a file you already have", detail: "Markdown or text. SuperWire copies it, so your file stays as it is", onOpen: () => void begin({ do: "openDocument" }, false)() }),
        row({ lead: "pencil", title: "Start with a blank page", detail: "Write first and turn sentences into rules later", onOpen: () => void begin({ do: "startDocument", from: "blank" }, true)() }),
      ]));
  }

  // ---------- The contents ----------

  function contents(): HTMLElement {
    const { sections } = plan();
    const missing = plan().systems.filter((s) => s.status === "active" && !sections.some((d) => d.system === s.id));
    const shown = kept.allMissing || missing.length <= FEW + 1 ? missing : missing.slice(0, FEW);
    const news = saving.at === "saving" ? "Saving..." : saving.at === "failed" ? "Not saved yet" : saving.at === "saved" && kept.writing ? `Saved ${ago(saving.when)}` : documentNews(plan());
    return panel({ back: ctx, title: "Game document", subtitle: news },
      saving.at === "failed" && notice("circle-alert", "Your last words are not saved", `${saving.why} They are still on the page.`, button("Try again", () => page?.flush(), { wide: true })),
      el("nav", { class: "group", "aria-label": "In this document" },
        el("div", { class: "group-head" }, el("h2", { class: "section-title" }, "In this document")),
        el("ul", { class: "doc-contents" }, sections.map(contentsRow)),
        kept.writing && el("div", { class: "doc-add" }, button("Add a section", () => void askForSection(doc), { kind: "link", icon: "plus" }))),
      missing.length > 0 && el("div", { class: "doc-missing" }, group("On the map, not written about", [
        ...shown.map((system) => row({ lead: system.icon ?? "box", title: system.name, detail: addWords(system), key: `write about ${system.id}`, onOpen: () => void writeAbout(doc, system) })),
        shown.length < missing.length && row({ lead: "chevron-down", title: `Show ${missing.length - shown.length} more`, trail: el("span"), key: "more to write about", onOpen: () => { kept.allMissing = true; doc.drawPanel(); } }),
      ])));
  }

  function contentsRow(section: DocSection): HTMLElement {
    const system = section.system === undefined ? undefined : findSystem(plan(), section.system);
    const problems = system?.status === "active" ? problemsAbout(plan(), { system: system.id }) : [];
    const current = section.id === here;
    const go = el("button", { type: "button", class: "doc-jump", key: `go to ${section.id}`, "aria-current": current ? "true" : undefined, onclick: () => jump(section.id) }, section.title);
    return el("li", { class: current ? "is-here" : "" }, go, (problems.length > 0 || (system && system.status !== "active")) && el("span", { class: "doc-marks" },
      system && system.status !== "active" && el("span", { title: offText(system) }, icon(system.status === "on_hold" ? "pause" : "ban", "small")),
      problems.slice(0, 4).map((problem) => problemMark(ctx, problem)), problems.length > 4 && el("span", { class: "small" }, `+${problems.length - 4}`)));
  }

  // ---------- Moving through the page ----------

  /** The page, or the whole tab when it is narrow and everything is stacked. */
  const scroller = (): HTMLElement => {
    const box = right.querySelector<HTMLElement>(".doc-scroll")!;
    return (getComputedStyle(box).overflowY === "visible" && element.closest<HTMLElement>(".screens")) || box;
  };
  const sectionNode = (id: Id): HTMLElement | null => right.querySelector<HTMLElement>(`[data-section="${CSS.escape(id)}"]`);
  const calm = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches || document.body.classList.contains("vscode-reduce-motion");
  /** While the page glides to a section, the ones it passes are not the one being read. */
  let gliding: { to: Id; until: number } | null = null;

  function jump(id: Id, smooth = true): void {
    const node = sectionNode(id);
    if (!node) return;
    gliding = { to: id, until: Date.now() + (smooth && !calm() ? 900 : 100) };
    node.scrollIntoView({ block: "start", behavior: smooth && !calm() ? "smooth" : "instant" });
    setHere(id);
  }

  function follow(): void {
    // Before main.ts has put the screen in the tab, nothing has a place yet.
    if (disposed || !page || !element.isConnected) return;
    if (!pill.hidden) placePill();
    if (gliding && Date.now() < gliding.until) return;
    gliding = null;
    const box = scroller(), nodes = [...right.querySelectorAll<HTMLElement>("[data-section]")];
    // Below where jump() leaves a title, also under the bar of a narrow tab (scroll-margin-top in document.css).
    const line = box.getBoundingClientRect().top + 160;
    const atEnd = box.scrollTop > 0 && box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
    const found = atEnd ? nodes.at(-1) : nodes.findLast((node) => node.getBoundingClientRect().top <= line) ?? nodes[0];
    setHere(found?.dataset["section"] ?? null);
  }

  function setHere(id: Id | null): void {
    if (id === here) return;
    here = id;
    doc.drawPanel();
  }

  // ---------- Turning words into a rule ----------

  const onPress = (event: PointerEvent): void => {
    pressing = true;
    if (!(event.target instanceof Node && pill.contains(event.target))) hidePill();
  };
  const onRelease = (): void => {
    if (!pressing) return;
    pressing = false;
    onSelect();
    // After the click itself, which comes right behind this.
    if (drawLater) setTimeout(draw);
    drawLater = false;
  };
  function hidePill(): void { pill.hidden = true; }

  function onSelect(): void {
    page?.selected?.();
    if (pressing || disposed) return;
    const picked = page?.picked?.();
    if (!picked) return hidePill();
    const label = pill.querySelector("span")!;
    label.textContent = picked.label;
    pill.title = "Ctrl+Enter";
    pill.hidden = false;
    placePill();
  }

  function placePill(): void {
    const selection = getSelection();
    const rects = selection?.rangeCount ? selection.getRangeAt(0).getClientRects() : undefined;
    const last = rects?.[rects.length - 1], area = scroller().getBoundingClientRect();
    if (!last || last.bottom < area.top || last.top > Math.min(area.bottom, innerHeight)) return hidePill();
    const size = pill.getBoundingClientRect(), right = Math.min(area.right, innerWidth) - 16;
    const beside = last.right + 14 + size.width <= right;
    pill.style.left = `${beside ? last.right + 14 : Math.max(area.left + 16, Math.min(last.left, right - size.width))}px`;
    pill.style.top = `${beside ? last.top + last.height / 2 - size.height / 2 : last.bottom + 8}px`;
  }

  // Pressing it must not take the selection away.
  pill.addEventListener("mousedown", (event) => event.preventDefault());
  pill.addEventListener("click", () => page?.makeRule?.(pill));
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || pill.hidden) return;
    event.preventDefault();
    page?.makeRule?.(pill);
  };
  const onHide = (): void => { void page?.flush(); };

  element.addEventListener("pointerdown", onPress);
  element.addEventListener("keydown", onKey);
  document.addEventListener("pointerup", onRelease);
  document.addEventListener("pointercancel", onRelease);
  document.addEventListener("selectionchange", onSelect);
  addEventListener("pagehide", onHide);
  addEventListener("resize", hidePill);
  // Scrolling does not bubble, and which box scrolls depends on the width of the tab.
  document.addEventListener("scroll", follow, { capture: true, passive: true });

  draw();
  const stop = ctx.onChange(() => { if (ctx.route().at === "document") draw(); });
  // After main.ts has put the page back where it was, or at the top on a first visit.
  queueMicrotask(() => {
    if (!page || disposed) return;
    if (route.at === "document" && route.section !== undefined && scroller().scrollTop === 0) jump(route.section, false);
    else follow();
  });

  return {
    element,
    dispose() {
      disposed = true;
      stop();
      document.removeEventListener("pointerup", onRelease);
      document.removeEventListener("pointercancel", onRelease);
      document.removeEventListener("selectionchange", onSelect);
      removeEventListener("pagehide", onHide);
      removeEventListener("resize", hidePill);
      document.removeEventListener("scroll", follow, { capture: true });
      page?.dispose();
    },
  };
};

// ---------- Shared by both pages ----------

interface Doc {
  ctx: PanelContext;
  plan(): Plan;
  drawPanel(): void;
  saved(next: Saving): void;
  show(section: Id): void;
  setWriting(on: boolean): void;
}

interface Page {
  body: HTMLElement;
  /** The buttons for writing. */
  tools?: HTMLElement;
  /** After the plan changed. */
  update(): void;
  /** Saves what is still being typed. */
  flush(): Promise<void>;
  /** After the caret moved. */
  selected?(): void;
  /** What could become a rule right now. */
  picked?(): { label: string } | null;
  makeRule?(anchor: HTMLElement): void;
  dispose(): void;
}

function sheetOf(doc: Doc, page: Page): HTMLElement {
  const size: HTMLButtonElement = iconButton("a-large-small", "Text size and rules", () => openLook(doc, page, size), { key: "text size" });
  const search: HTMLButtonElement = iconButton("search", "Find in this document", () => openSearch(doc, page, search), { key: "find" });
  search.dataset["search"] = "true";
  setSize(page);
  return el("section", { class: "sheet doc-sheet", "aria-label": kept.writing ? "Write your game document" : "Read your game document" },
    el("header", { class: "doc-bar" },
      segments("Read or write", [{ value: false, label: "Read", icon: "book-open" }, { value: true, label: "Write", icon: "pencil" }], kept.writing, (on) => {
        doc.setWriting(on);
        focusOn(on ? "Write" : "Read");
      }),
      page.tools, el("div", { class: "doc-end" }, size, search)),
    el("div", { class: "sheet-body doc-scroll", "data-scroll": true, key: "document" }, page.body));
}

const setSize = (page: Page): void => page.body.style.setProperty("--doc-size", `${SIZES[kept.size].px}px`);

/** Two or three choices side by side, one of them on. */
function segments<T>(label: string, items: { value: T; label: string; icon?: string }[], value: T, onPick: (value: T) => void): HTMLElement {
  return el("div", { class: "segments", role: "group", "aria-label": label }, items.map((item) =>
    el("button", { type: "button", class: "segment", "aria-pressed": item.value === value, key: item.label, onclick: () => { if (item.value !== value) onPick(item.value); } },
      item.icon && icon(item.icon, "small"), item.label)));
}

function openLook(doc: Doc, page: Page, anchor: HTMLElement): void {
  const content = el("div", { class: "stack" });
  const draw = (): void => replaceKeeping(content,
    el("div", { class: "stack-s" }, el("div", { class: "section-title" }, "Text size"),
      segments("Text size", (Object.keys(SIZES) as Size[]).map((value) => ({ value, label: SIZES[value].label })), kept.size, (size) => {
        kept.size = size;
        setSize(page);
        saveLook();
        draw();
      })),
    !kept.writing && switchRow({ title: "Show rules", detail: "Turn off to read only the writing", on: kept.rules, onChange: (on) => {
      kept.rules = on;
      saveLook();
      page.update();
      draw();
    } }));
  draw();
  popover(anchor, "Text size and rules", content);
}

function openSearch(doc: Doc, page: Page, anchor: HTMLElement): void {
  const results = el("div", { class: "doc-search-results" });
  const find = field({ label: "Find in this document", placeholder: "Such as: gold pets", onInput: (value) => draw(value) });
  const close = popover(anchor, "Find in this document", el("div", { class: "doc-search" }, find.element, results));
  const open = (section: Id, node: HTMLElement | undefined): void => {
    close();
    if (!node) return doc.show(section);
    node.scrollIntoView({ block: "center", behavior: "instant" });
    node.classList.remove("doc-found");
    void node.offsetWidth;
    node.classList.add("doc-found");
    setTimeout(() => node.classList.remove("doc-found"), 2400);
  };
  const draw = (value: string): void => {
    const words = value.toLowerCase().split(/\s+/).filter(Boolean);
    const has = (text: string): boolean => words.every((word) => text.toLowerCase().includes(word));
    // What is on the page is searched, so rules are found too and every match can be shown.
    const found = words.length === 0 ? [] : [...page.body.querySelectorAll<HTMLElement>("[data-section]")].flatMap((node) => {
      const id = node.dataset["section"]!, title = doc.plan().sections.find((s) => s.id === id)?.title ?? "";
      const lines = [...node.querySelectorAll<HTMLElement>(".doc-writing > p, .doc-writing h3, .doc-writing li, .doc-words")].filter((line) => has(line.textContent ?? ""));
      return [...(has(title) ? [{ id, title, line: undefined, detail: "Section" }] : []), ...lines.map((line) => ({ id, title, line, detail: around(line.textContent ?? "", words[0]!) }))];
    });
    replaceKeeping(results,
      words.length > 0 && found.length === 0 && el("p", { class: "small muted", style: { padding: "4px 8px 12px" } }, "Nothing found. Try fewer or shorter words."),
      found.slice(0, 30).map(({ id, title, line, detail }, i) => row({ title, detail, key: `found ${i}`, onOpen: () => open(id, line) })),
      found.length > 30 && el("p", { class: "small muted", style: { padding: "8px" } }, `And ${found.length - 30} more. Add a word to find fewer.`));
  };
  find.input.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key !== "Enter") return;
    // Closing gives focus back to a button, which the same key would press.
    event.preventDefault();
    results.querySelector("button")?.click();
  });
}

/** The words around the first match. */
function around(text: string, word: string): string {
  const at = Math.max(0, text.toLowerCase().indexOf(word) - 30);
  return `${at > 0 ? "..." : ""}${text.slice(at, at + 90)}${text.length > at + 90 ? "..." : ""}`;
}

function heading(doc: Doc): Child {
  const { game } = doc.plan();
  return [
    el("h1", { class: "doc-name" }, game.name), game.pitch && el("p", { class: "doc-pitch" }, game.pitch),
    kept.writing && el("div", { class: "doc-edit-game" }, button("Edit the name and idea", () => void editGame(doc.ctx), { kind: "link", small: true, key: "edit the game" })),
  ];
}

/** The rules of a section's system, straight from the plan, so the document can never say something else. */
function rulesBox(doc: Doc, section: DocSection): HTMLElement | null {
  const { ctx } = doc, plan = doc.plan();
  const system = section.system === undefined ? undefined : findSystem(plan, section.system);
  if (!system) return null;
  const open = button(system.status === "active" ? `Open ${short(system.name, 30)}` : "See more or reopen", () => ctx.go(systemRoute(plan, system.id)), { kind: "link", small: true, key: `open ${system.id}` });
  if (system.status !== "active") {
    return el("div", { class: "doc-rules" }, el("div", { class: "doc-rules-head" }, el("span", null, offText(system)), open),
      el("div", { class: "doc-rule" }, el("span", { class: "doc-lead" }, icon(system.status === "on_hold" ? "pause" : "ban")), el("div", null, system.statusNote?.reason ?? "No reason was written down.")));
  }
  const link = (problem: (typeof plan.problems)[number]): HTMLElement => el("button", {
    type: "button", class: `problem-link ${problem.kind}`, key: `problem-${problem.no}`, onclick: () => ctx.go({ at: "problem", problem: problem.id }),
  }, el("span", null, problemWords(plan, problem, system)), icon("chevron-right", "small"));
  const rules = system.rules.filter((rule) => rule.status === "active");
  const wide = problemsAbout(plan, { system: system.id }).filter((p) => !p.about.some((a) => a.system === system.id && rules.some((rule) => rule.id === a.rule)));
  return el("div", { class: "doc-rules", role: "group", "aria-label": `Rules of ${system.name}` },
    el("div", { class: "doc-rules-head" }, el("span", null, "Rules from your plan"), open),
    rules.map((rule) => {
      const ref = { system: system.id, rule: rule.id }, { kind, problem } = markOf(plan, ref), problems = problemsAbout(plan, ref);
      return el("div", { class: "doc-rule" }, el("span", { class: "doc-lead" }, problem ? problemMark(ctx, problem) : mark(kind)), el("div", { class: "doc-words" }, rule.text),
        el("div", { class: "doc-state" }, buildText(rule).label), problems.length > 0 && el("div", { class: "doc-links" }, problems.map(link)));
    }),
    rules.length === 0 && el("div", { class: "muted" }, "No rules yet."),
    wide.map((problem) => el("div", { class: "doc-rule" }, el("span", { class: "doc-lead" }, problemMark(ctx, problem)), el("div", { class: "doc-links", style: { "grid-column": "2" } }, link(problem)))));
}

function problemWords(plan: Plan, problem: Plan["problems"][number], system: System): string {
  if (problem.kind === "look_into") return `Look into: ${short(problem.title, 100)}`;
  const others = [...new Set(problem.about.map((a) => a.system).filter((id) => id !== system.id))].map((id) => systemName(plan, id));
  return others.length > 0 ? `Contradicts ${listOf(others)}` : "Contradicts another rule here";
}

// ---------- Reading ----------

function readPage(doc: Doc): Page {
  const body = el("article", { class: "doc" });
  let last = "";
  const update = (): void => {
    const plan = doc.plan();
    // Drawing again would drop what someone has selected to copy, so it only happens when something here changed.
    const now = JSON.stringify([kept.rules, plan.game, plan.sections, kept.rules && [plan.systems, openProblems(plan)]]);
    if (now === last) return;
    last = now;
    replaceKeeping(body, heading(doc), plan.sections.map((section) => {
      const rules = kept.rules ? rulesBox(doc, section) : null;
      return el("section", { class: "doc-section", "data-section": section.id, "aria-label": section.title },
        el("h2", { class: "doc-title" }, section.title),
        section.text ? el("div", { class: "doc-writing" }, drawBlocks(parseWriting(section.text))) : !section.below && el("p", { class: "doc-nothing" }, "Nothing written yet."),
        rules, section.below && el("div", { class: "doc-writing" }, drawBlocks(parseWriting(section.below))));
    }));
  };
  update();
  return { body, update, flush: async () => undefined, dispose: () => undefined };
}

// ---------- Writing ----------

type Part = "title" | "text" | "below";
const PARTS: Part[] = ["title", "text", "below"];

function writePage(doc: Doc): Page {
  const top = el("header"), list = el("div");
  const body = el("article", { class: "doc" }, top, list);
  const editors = new Map<Id, Editor>();
  /** The field the caret was in last, so the buttons still know it while a menu is open. */
  let last: { field: HTMLElement; range: Range } | null = null;

  const update = (): void => {
    replaceKeeping(top, heading(doc));
    const { sections } = doc.plan();
    for (const [id, editor] of editors) {
      if (sections.some((s) => s.id === id)) continue;
      editor.element.remove();
      void editor.close();
      editors.delete(id);
    }
    sections.forEach((section, i) => {
      let editor = editors.get(section.id);
      if (editor) editor.update(section);
      else editors.set(section.id, editor = createEditor(doc, section));
      // Moved only when it is out of place, because moving it takes the caret away.
      if (list.children[i] !== editor.element) list.insertBefore(editor.element, list.children[i] ?? null);
    });
  };

  const activeField = (): HTMLElement | null => {
    const node = getSelection()?.anchorNode;
    const found = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>(".doc-writing.doc-field");
    return found && body.contains(found) ? found : null;
  };
  const restore = (): boolean => {
    if (!last || !body.contains(last.field)) {
      const first = [...editors.values()][0];
      first?.focus();
      return first !== undefined;
    }
    last.field.focus();
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(last.range);
    return true;
  };
  const run = (command: string, value?: string) => (): void => {
    if (!activeField() && !restore()) return;
    document.execCommand(command, false, value);
    selected();
  };

  // ---------- The buttons ----------

  const kinds: { label: string; icon: string; tag: string; pick(): void }[] = [
    { label: "Normal text", icon: "type", tag: "P", pick: () => setKind("p") },
    { label: "Sub-heading", icon: "heading", tag: "H3", pick: () => setKind("h3") },
    { label: "Bulleted list", icon: "list", tag: "UL", pick: () => setKind("ul") },
    { label: "Numbered list", icon: "list-ordered", tag: "OL", pick: () => setKind("ol") },
  ];
  const kindNow = (): string => {
    const field = activeField(), block = field && caretBlock(field);
    return block?.closest("ul, ol")?.tagName ?? (block?.tagName === "H3" ? "H3" : "P");
  };
  function setKind(kind: "p" | "h3" | "ul" | "ol"): void {
    if (!restore()) return;
    const now = kindNow().toLowerCase();
    const list = { ul: "insertUnorderedList", ol: "insertOrderedList" } as const;
    if (now === kind) return;
    // Leaving a list is done by the same command that makes one.
    if ((now === "ul" || now === "ol") && kind !== "ul" && kind !== "ol") document.execCommand(list[now]);
    if (kind === "ul" || kind === "ol") {
      if (now === "h3") document.execCommand("formatBlock", false, "p");
      document.execCommand(list[kind]);
    } else document.execCommand("formatBlock", false, kind);
    selected();
  }
  const kindButton: HTMLButtonElement = button("Normal text", () => menu(kindButton, kinds.map((kind) => ({ label: kind.label, icon: kind.icon, onPick: kind.pick }))), { kind: "quiet", key: "kind of text" });
  kindButton.classList.add("doc-kind");
  kindButton.append(icon("chevron-down", "small"));
  const bold = iconButton("bold", "Bold", run("bold")), italic = iconButton("italic", "Italic", run("italic"));
  const bullets = iconButton("list", "Bulleted list", () => { if (activeField() || restore()) setKind(kindNow() === "UL" ? "p" : "ul"); });
  bold.title = "Bold, Ctrl+B";
  italic.title = "Italic, Ctrl+I";
  const tools = el("div", { class: "doc-tools", role: "toolbar", "aria-label": "How the text looks" }, kindButton, bold, italic, bullets);
  // The caret stays where it is while a button is pressed.
  tools.addEventListener("mousedown", (event) => event.preventDefault());

  function selected(): void {
    const field = activeField(), selection = getSelection();
    if (field && selection?.rangeCount) last = { field, range: selection.getRangeAt(0).cloneRange() };
    const kind = kindNow();
    kindButton.querySelector("span")!.textContent = kinds.find((k) => k.tag === kind)!.label;
    bold.setAttribute("aria-pressed", String(field !== null && document.queryCommandState("bold")));
    italic.setAttribute("aria-pressed", String(field !== null && document.queryCommandState("italic")));
    bullets.setAttribute("aria-pressed", String(kind === "UL"));
  }

  // ---------- A sentence that is really a rule ----------

  const pick = (): { editor: Editor; field: HTMLElement; words: string; system?: System } | null => {
    const field = activeField(), selection = getSelection();
    if (!field || !selection || selection.isCollapsed || !selection.rangeCount) return null;
    const { startContainer, endContainer } = selection.getRangeAt(0);
    const block = (node: Node): Element | null | undefined => (node instanceof Element ? node : node.parentElement)?.closest("p, h3, li, .doc-field");
    // A triple click ends at the start of the next paragraph, so only the words count.
    const words = selection.toString().trim();
    if (words.length < 3 || words.length > 300 || /\n/.test(words) || (block(startContainer) !== block(endContainer) && selection.getRangeAt(0).endOffset !== 0)) return null;
    const editor = [...editors.values()].find((e) => e.element.contains(field));
    if (!editor) return null;
    const id = editor.section().system, system = id === undefined ? undefined : findSystem(doc.plan(), id);
    if (system && system.status !== "active") return null;
    return { editor, field, words: capital(words.replace(/[.;,]+$/, "")), ...(system ? { system } : {}) };
  };

  function makeRule(anchor: HTMLElement): void {
    const picked = pick();
    if (!picked) return;
    const { editor, field, words, system } = picked;
    if (system) {
      widen(getSelection()!);
      document.execCommand("delete");
      const undo = (): void => {
        field.focus();
        document.execCommand("undo");
      };
      return void editor.makeRule(words, system.id).then((why) => {
        if (why === null) return toast(`It is a rule of ${system.name} now`);
        undo();
        toast(why, { kind: "error" });
      });
    }
    // Here no rules are shown under the writing, so the sentence stays and the plan gets it too.
    const add = (to: Id | "game", name: string) => async (): Promise<void> => {
      const why = await editor.makeRule(words, to);
      if (why !== null) return toast(why, { kind: "error" });
      toast(`Added to the rules of ${name}`, to === "game" ? {} : { action: { label: "Open", onClick: () => doc.ctx.go(systemRoute(doc.plan(), to)) } });
    };
    const systems = doc.plan().systems.filter((s) => s.status === "active").sort((a, b) => a.name.localeCompare(b.name));
    menu(anchor, [
      { label: "The whole game", detail: "Every system follows it", icon: "globe", onPick: add("game", "the whole game") }, ...(systems.length > 0 ? ["line" as const] : []),
      ...systems.map((s) => ({ label: s.name, icon: s.icon ?? "box", onPick: add(s.id, s.name) })),
    ]);
  }

  update();
  return {
    body, tools, update, selected, makeRule,
    picked() {
      const picked = pick();
      return picked && { label: picked.system ? `Make it a rule in ${short(picked.system.name, 30)}` : "Make it a rule in..." };
    },
    flush: async () => { await Promise.all([...editors.values()].map((editor) => editor.flush())); },
    dispose() { for (const editor of editors.values()) void editor.close(); },
  };
}

/** Takes the full stop and the space after a sentence along, so nothing is left behind where it was. */
function widen(selection: Selection): void {
  const range = selection.getRangeAt(0), { endContainer: node } = range;
  if (node.nodeType !== Node.TEXT_NODE) return;
  const rest = (node.nodeValue ?? "").slice(range.endOffset);
  const more = /^[.;,]?\s?/.exec(rest)?.[0].length ?? 0;
  if (more > 0) range.setEnd(node, range.endOffset + more);
}

interface Editor {
  element: HTMLElement;
  section(): DocSection;
  update(section: DocSection): void;
  flush(): Promise<void>;
  /** Saves for the last time. Words that could not be saved can still be copied. */
  close(): Promise<void>;
  /** Saves the writing together with a new rule. Resolves to why it did not work, or null. */
  makeRule(rule: string, system: Id | "game"): Promise<string | null>;
  focus(): void;
}

/**
 * One section while it is written. What is on the page is always the person's: the plan is only drawn over it when they
 * have not typed anything new, and when both changed they choose.
 */
function createEditor(doc: Doc, start: DocSection): Editor {
  const { ctx } = doc;
  let section = start;
  /** What the plan holds, as far as this page knows. */
  const base: Record<Part, string> = { title: start.title, text: start.text, below: start.below ?? "" };
  /** The same as it reads on the page. A file written by hand can hold it in another form, which is no reason to save. */
  const shown = { ...base };
  /** Words on their way to the plan. */
  let sending: SectionWords = {};
  /** What the plan says instead, for parts that changed on both sides. */
  let clash: SectionWords | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, waitingSince = 0;
  let chain: Promise<void> = Promise.resolve();

  const typed = (): void => {
    clearTimeout(timer);
    waitingSince ||= Date.now();
    timer = setTimeout(() => void flush(), Math.min(PAUSE_MS, Math.max(0, waitingSince + LONGEST_MS - Date.now())));
  };
  const title = el("h2", { class: "doc-title doc-field", contentEditable: "plaintext-only", role: "textbox", "aria-label": "Title of this section", spellcheck: true, key: `title of ${start.id}` }, start.title);
  title.addEventListener("input", typed);
  title.addEventListener("blur", () => {
    if (words("title") === "") title.textContent = base.title;
    void flush();
  });
  title.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    if (!event.ctrlKey && !event.metaKey) text.focus();
  });
  const make = (part: "text" | "below", label: string): WritingField =>
    writingField({ label: `${label} ${start.title}`, key: `${part} of ${start.id}`, placeholder: "Write here", value: base[part], onInput: typed, onDone: () => void flush() });
  const text = make("text", "What you write about"), below = make("below", "Under the rules of");
  const more: HTMLButtonElement = iconButton("ellipsis", `More for ${short(start.title, 40)}`, () => sectionMenu(doc, section, more), { key: `more for section ${start.id}` });
  const problem = el("div"), rules = el("div");
  const element = el("section", { class: "doc-section", "data-section": start.id }, el("div", { class: "doc-head" }, title, more), problem, text.element, rules, below.element);

  const words = (part: Part): string => (part === "title" ? (title.textContent ?? "").replace(/\s+/g, " ").trim() : (part === "text" ? text : below).value());
  const typedIn = (part: Part): boolean => words(part) !== shown[part] && (part !== "title" || words(part) !== "");
  const show = (part: Part, value: string): void => {
    if (part !== "title") (part === "text" ? text : below).set(value);
    else title.textContent = value;
    shown[part] = words(part);
  };
  for (const part of PARTS) shown[part] = words(part);
  /** What was typed since the last save. A title nobody finished is left out. */
  const news = (): { was: SectionWords; now: SectionWords } => {
    const was: SectionWords = {}, now: SectionWords = {};
    for (const part of PARTS) {
      if (!typedIn(part)) continue;
      was[part] = base[part];
      now[part] = words(part);
    }
    return { was, now };
  };

  /** One save after another, so a later one always knows what the plan holds. */
  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const result = chain.then(job);
    chain = result.then(() => undefined, () => undefined);
    return result;
  }
  async function send(now: SectionWords, action: HumanAction): Promise<string | null> {
    clearTimeout(timer);
    waitingSince = 0;
    sending = now;
    doc.saved({ at: "saving" });
    try {
      await ctx.act(action);
      Object.assign(base, now);
      Object.assign(shown, now);
      doc.saved({ at: "saved", when: new Date().toISOString() });
      return null;
    } catch (error) {
      return messageOf(error);
    } finally {
      sending = {};
    }
  }
  const flush = (): Promise<void> => inTurn(async () => {
    const { was, now } = news();
    if (clash || Object.keys(now).length === 0) return;
    const why = await send(now, { do: "writeSection", section: start.id, was, now });
    if (why === null) return;
    // The new state is here before the refusal, so a change made elsewhere is already known.
    update(section);
    doc.saved(clash ? { at: "idle" } : { at: "failed", why });
  });

  function drawClash(): void {
    problem.replaceChildren(...(clash ? [el("div", { class: "doc-clash" }, notice("files", "This section was changed somewhere else too",
      "Your words are still on this page, but not saved. Choose which to keep.",
      card(PARTS.flatMap((part) => (clash?.[part] === undefined ? [] : [el("div", null, el("div", { class: "quote-label" }, part === "title" ? "The other title" : "The other words"),
        el("div", { class: "prose" }, (part === "title" ? clash[part] : plainWriting(clash[part] ?? "")) || "Nothing"))]))),
      buttons(button("Use the other words", () => settle(false)), button("Keep my words", () => settle(true), { kind: "primary" }))))] : []));
  }
  function settle(mine: boolean): void {
    for (const part of PARTS) {
      const other = clash?.[part];
      if (other === undefined) continue;
      base[part] = other;
      if (mine) shown[part] = other;
      else show(part, other);
    }
    clash = null;
    drawClash();
    if (mine) void flush();
    text.focus();
  }

  function update(next: DocSection): void {
    section = next;
    const other: SectionWords = {};
    for (const part of PARTS) {
      const incoming = next[part] ?? "";
      if (incoming === base[part]) continue;
      if (incoming === sending[part] || incoming === words(part)) base[part] = shown[part] = incoming;
      else if (!typedIn(part)) {
        base[part] = incoming;
        show(part, incoming);
      } else other[part] = incoming;
    }
    clash = Object.keys(other).length > 0 ? other : null;
    drawClash();
    replaceKeeping(rules, rulesBox(doc, next));
    below.element.hidden = !next.system && !base.below && !words("below");
    more.setAttribute("aria-label", `More for ${short(next.title, 40)}`);
  }
  update(start);

  return {
    element, update, flush,
    async close() {
      await flush();
      const lost = PARTS.filter(typedIn).map(words);
      if (lost.length === 0) return;
      toast(`Your last words in "${short(base.title, 40)}" were not saved.`, { kind: "error", action: { label: "Copy them", onClick: () => void navigator.clipboard.writeText(lost.join("\n\n")) } });
    },
    section: () => section,
    makeRule: (rule, system) => inTurn(async () => {
      if (clash) return "Choose which words to keep first.";
      const { was, now } = news();
      const why = await send(now, { do: "makeRule", section: start.id, was, now, rule, system });
      if (why !== null) doc.saved({ at: "idle" });
      return why;
    }),
    focus: () => text.focus(),
  };
}

// ---------- Sections ----------

function sectionMenu(doc: Doc, section: DocSection, anchor: HTMLElement): void {
  const { ctx } = doc, plan = doc.plan(), { sections } = plan;
  const at = sections.findIndex((s) => s.id === section.id);
  const system = section.system === undefined ? undefined : findSystem(plan, section.system);
  const move = (after: Id | null) => async (): Promise<void> => {
    await ctx.act({ do: "moveSection", section: section.id, after });
    doc.show(section.id);
    focusOn(`more for section ${section.id}`);
  };
  const free = plan.systems.filter((s) => s.status === "active" && !sections.some((d) => d.system === s.id));
  const same = plan.systems.some((s) => normalise(s.name) === normalise(section.title));
  const link: MenuItem[] = system
    ? [{ label: "Take the rules out of it", detail: "They stay in your plan", icon: "x", onPick: () => ctx.act({ do: "linkSection", section: section.id, system: null }) }]
    : [
      ...(free.length > 0 ? [{ label: "Show a system's rules in it", icon: "link", more: true, onPick: () => menu(anchor, free.map((s) => ({
        label: s.name, icon: s.icon ?? "box", detail: count(s.rules.filter((r) => r.status === "active").length, "rule"), onPick: () => ctx.act({ do: "linkSection", section: section.id, system: s.id }),
      }))) }] : []),
      ...(same ? [] : [{ label: "Add it to the map as a system", detail: "Its rules then show here", icon: "waypoints", onPick: () => addToMap(doc, section) }]),
    ];
  menu(anchor, [
    { label: "Move up", icon: "arrow-up", disabled: at <= 0, onPick: move(sections[at - 2]?.id ?? null) },
    { label: "Move down", icon: "chevron-down", disabled: at === sections.length - 1, onPick: move(sections[at + 1]?.id ?? null) },
    "line", ...link, "line",
    { label: "Remove this section", detail: system ? "The rules stay in your plan" : "Only the writing goes", icon: "trash-2", onPick: () => void removeSection(doc, section.id) },
  ]);
}

async function addToMap(doc: Doc, { id, title, text }: DocSection): Promise<void> {
  const { ctx } = doc, system = slug(title, usedIds(doc.plan()));
  const first = parseWriting(text).find((block) => block.kind === "text");
  const summary = first ? /^[\s\S]{0,200}?[.!?](?=\s|$)/.exec(blockText(first))?.[0] ?? short(blockText(first), 200) : "";
  await ctx.act({ do: "edit", changes: [{ type: "add_system", id: system, name: title, summary: summary.replaceAll("\n", " "), why: "", when: "ship" }] });
  await ctx.act({ do: "linkSection", section: id, system });
  toast(`${title} is on the map now. Select a sentence here to make it a rule.`, { action: { label: "Open", onClick: () => ctx.go({ at: "system", system }) } });
}

async function removeSection(doc: Doc, id: Id): Promise<void> {
  const { ctx } = doc, sections = doc.plan().sections, at = sections.findIndex((s) => s.id === id), section = sections[at];
  if (!section) return;
  const only = sections.length === 1;
  const done = await dialog({
    title: `Remove "${short(section.title)}"?`, confirm: "Remove the section",
    text: `${section.text || section.below ? "Its writing goes with it." : "Nothing is written in it."}${section.system ? " Its rules stay in your plan." : ""}${only ? " It is the last one, so your document starts over." : ""}`,
    run: () => ctx.act({ do: "removeSection", section: id }).then(() => true),
  });
  if (!done) return;
  const above = sections[at - 1]?.id ?? null;
  const putBack = async (): Promise<void> => {
    const again = newSectionId(doc.plan(), section.title);
    await ctx.act({ do: "edit", changes: [{
      type: "add_section", id: again, title: section.title, text: section.text, ...(section.below ? { below: section.below } : {}), ...(section.system ? { system: section.system } : {}),
    }] });
    await ctx.act({ do: "moveSection", section: again, after: above });
    doc.show(again);
  };
  toast(`Removed "${short(section.title)}"`, { action: { label: "Put it back", onClick: () => { putBack().catch((error: unknown) => toast(messageOf(error), { kind: "error" })); } } });
}

const addWords = (system: System): string => {
  const rules = system.rules.filter((rule) => rule.status === "active").length;
  return rules > 0 ? `Add a section with its ${count(rules, "rule")}` : "Add a section";
};

/** Adds the section and leaves the caret in it. */
async function add(doc: Doc, section: { title: string; text: string; system?: Id }): Promise<void> {
  const id = newSectionId(doc.plan(), section.title);
  await doc.ctx.act({ do: "edit", changes: [{ type: "add_section", id, ...section }] });
  doc.setWriting(true);
  doc.show(id);
  focusOn(`text of ${id}`);
}

async function writeAbout(doc: Doc, system: System): Promise<void> {
  try {
    await add(doc, { title: system.name, system: system.id, text: [system.summary, system.why].filter((words) => words.trim()).join("\n\n") });
  } catch (error) {
    toast(messageOf(error), { kind: "error" });
  }
}

async function askForSection(doc: Doc): Promise<void> {
  const title = field({ label: "What is it about?", placeholder: "Such as: the story" });
  await dialog({
    title: "Add a section", content: title.element, confirm: "Add it",
    run: async () => {
      if (title.value()) return add(doc, { title: title.value(), text: "" }).then(() => true);
      title.setError("Give it a title first.");
      title.input.focus();
      return false;
    },
  });
  document.querySelector<HTMLElement>(".doc-section:last-child .doc-writing")?.focus();
}
