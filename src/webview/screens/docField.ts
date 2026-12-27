// The text of the game document on the page: drawn from blocks, typed in, and read back into blocks.
// Words only ever go in as text nodes, also when they were pasted.

import { formatWriting, parseWriting, simplify, type Block, type Span } from "../../core/writing";
import { el } from "../ui";

// ---------- Blocks on the page ----------

function spanNode({ text, bold, italic }: Span): Node {
  const lines = text.split("\n").flatMap((line, i): Node[] => [...(i > 0 ? [el("br")] : []), ...(line ? [document.createTextNode(line)] : [])]);
  const inner = italic ? el("em", null, lines) : lines;
  if (bold) return el("strong", null, inner);
  if (inner instanceof Node) return inner;
  const all = document.createDocumentFragment();
  all.append(...lines);
  return all;
}

/** Paragraphs, sub-headings and lists, with a list inside the item above it. */
export function drawBlocks(blocks: Block[]): HTMLElement[] {
  const top: HTMLElement[] = [];
  /** The open lists, outermost first. */
  let lists: { kind: Block["kind"]; node: HTMLElement }[] = [];
  for (const block of blocks) {
    const words = block.spans.map(spanNode);
    if (block.kind === "text" || block.kind === "heading") {
      lists = [];
      top.push(el(block.kind === "text" ? "p" : "h3", null, words));
      continue;
    }
    const depth = Math.min(block.depth ?? 0, lists.length);
    lists = lists.slice(0, depth + 1);
    if (lists[depth] && lists[depth].kind !== block.kind) lists.pop();
    if (!lists[depth]) {
      const node = el(block.kind === "bullet" ? "ul" : "ol");
      const above = lists.at(-1)?.node.lastElementChild;
      if (above) above.append(node);
      else top.push(node);
      lists.push({ kind: block.kind, node });
    }
    lists[depth]!.node.append(el("li", null, words));
  }
  return top;
}

const SKIP = new Set(["SCRIPT", "STYLE", "HEAD", "TEMPLATE", "TITLE", "META", "LINK", "IMG", "SVG", "BUTTON", "INPUT", "SELECT", "TEXTAREA"]);
const OWN_LINE = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|BLOCKQUOTE|PRE|TABLE|THEAD|TBODY|TR|FIGURE|DL|DT|DD|HR|FORM)$/;

/** Reads a part of a page back into blocks. typed is false for a page from elsewhere, where a new line in the source is only a space. */
export function readBlocks(root: Node, typed = true): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  const end = (): void => { current = null; };
  const begin = (kind: Block["kind"], depth = 0): void => {
    current = { kind, spans: [], ...(depth > 0 ? { depth } : {}) };
    blocks.push(current);
  };
  type Style = Omit<Span, "text">;
  type List = { kind: "bullet" | "number"; depth: number } | null;
  const add = (text: string, style: Style, list: List): void => {
    if (!current && text.trim() === "" && text !== "\n") return;
    if (!current) begin(list?.kind ?? "text", list?.depth);
    current!.spans.push({ text, ...style });
  };
  const walk = (node: Node, style: Style, list: List, lines: boolean): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.nodeValue ?? "").replaceAll("\u00a0", " ").replaceAll("\u200b", "");
      return add(lines ? text : text.replace(/\s+/g, " "), style, list);
    }
    if (!(node instanceof Element) || SKIP.has(node.tagName.toUpperCase())) return;
    const tag = node.tagName.toUpperCase();
    // Read from the attribute, because the panel's security policy leaves the style of a copied page empty.
    const own = { ...style }, css = node.getAttribute("style") ?? "";
    if (tag === "B" || tag === "STRONG" || /font-weight:\s*(bold|[6-9]00)/i.test(css)) own.bold = true;
    if (/font-weight:\s*(normal|[1-4]00)/i.test(css)) delete own.bold;
    if (tag === "I" || tag === "EM" || /font-style:\s*italic/i.test(css)) own.italic = true;
    if (/font-style:\s*normal/i.test(css)) delete own.italic;
    const into = (next: { list?: List; lines?: boolean } = {}): void => {
      for (const child of node.childNodes) walk(child, own, next.list === undefined ? list : next.list, next.lines ?? lines);
    };
    if (tag === "BR") return add("\n", style, list);
    if (tag === "UL" || tag === "OL") {
      end();
      into({ list: { kind: tag === "UL" ? "bullet" : "number", depth: list ? list.depth + 1 : 0 } });
      return end();
    }
    if (tag === "LI") {
      begin(list?.kind ?? "bullet", list?.depth);
      into({ list: list ?? { kind: "bullet", depth: 0 } });
      return end();
    }
    if (/^H[1-6]$/.test(tag)) {
      begin("heading");
      into();
      return end();
    }
    if (OWN_LINE.test(tag)) {
      // A paragraph right inside a list item is the item's own text.
      const fresh = list !== null && current !== null && current.spans.length === 0;
      if (!fresh) end();
      into({ lines: lines || tag === "PRE" });
      return end();
    }
    if (tag === "TD" || tag === "TH") {
      into();
      return add(" ", style, list);
    }
    into();
  };
  walk(root, {}, null, typed);
  return blocks;
}

// ---------- A field to type in ----------

export interface WritingField {
  element: HTMLElement;
  /** What is typed, as it is saved. */
  value(): string;
  /** Replaces everything in it, and forgets what could be undone. */
  set(text: string): void;
  focus(): void;
}

export function writingField(options: { label: string; key: string; placeholder: string; value: string; onInput(): void; onDone(): void }): WritingField {
  const element = el("div", {
    class: "doc-writing doc-field", role: "textbox", "aria-multiline": true, "aria-label": options.label, contentEditable: "true", spellcheck: true,
    key: options.key, "data-placeholder": options.placeholder,
  });
  const value = (): string => formatWriting(readBlocks(element));
  const showEmpty = (): void => {
    element.classList.toggle("is-empty", (element.textContent ?? "").trim() === "" && !element.querySelector("li, h3"));
  };
  const set = (text: string): void => {
    const blocks = drawBlocks(parseWriting(text));
    // The browser needs a paragraph to type in.
    element.replaceChildren(...(blocks.length > 0 ? blocks : [el("p", null, el("br"))]));
    showEmpty();
  };
  const changed = (): void => {
    if (!element.firstElementChild && document.activeElement === element) document.execCommand("formatBlock", false, "p");
    showEmpty();
    options.onInput();
  };
  element.addEventListener("input", changed);
  element.addEventListener("focus", () => document.execCommand("defaultParagraphSeparator", false, "p"));
  element.addEventListener("blur", options.onDone);
  element.addEventListener("beforeinput", (event) => { if (startsBlock(element, event)) event.preventDefault(); });
  element.addEventListener("paste", (event) => {
    event.preventDefault();
    paste(event.clipboardData);
  });
  // Files and page parts dropped in would land as they are. Words can still be moved around inside the field.
  element.addEventListener("drop", (event) => {
    if (event.dataTransfer?.types.some((type) => type === "Files" || type === "text/uri-list")) event.preventDefault();
  });
  element.addEventListener("keydown", (event) => {
    const { key } = event, command = event.ctrlKey || event.metaKey;
    if (key === "Tab" && inList(element)) {
      event.preventDefault();
      event.stopPropagation();
      document.execCommand(event.shiftKey ? "outdent" : "indent");
    } else if (command && !event.altKey && !event.shiftKey && (key === "b" || key === "i")) {
      // VS Code would hide its side bar for the same keys.
      event.preventDefault();
      event.stopPropagation();
      document.execCommand(key === "b" ? "bold" : "italic");
    }
  });
  set(options.value);
  return {
    element, value, set,
    focus() {
      element.focus();
      const selection = getSelection();
      selection?.selectAllChildren(element);
      selection?.collapseToEnd();
    },
  };
}

/** The paragraph, sub-heading or list item the caret is in. */
export function caretBlock(field: HTMLElement): HTMLElement | null {
  const node = getSelection()?.anchorNode;
  const at = node instanceof Element ? node : node?.parentElement;
  const block = at?.closest<HTMLElement>("p, h3, li, div:not(.doc-field)");
  return block && field.contains(block) ? block : null;
}

const inList = (field: HTMLElement): boolean => caretBlock(field)?.closest("ul, ol") != null;

/** "- " starts a list and "# " a sub-heading, the way people know it from other places. */
function startsBlock(field: HTMLElement, event: InputEvent): boolean {
  const selection = getSelection();
  if (event.inputType !== "insertText" || event.data !== " " || !selection?.isCollapsed || !selection.anchorNode) return false;
  const block = caretBlock(field);
  if (!block || block.tagName !== "P") return false;
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(selection.anchorNode, selection.anchorOffset);
  const typed = before.toString();
  const command = /^[-*]$/.test(typed) ? "insertUnorderedList" : /^1[.)]$/.test(typed) ? "insertOrderedList" : /^#{1,3}$/.test(typed) ? "formatBlock" : null;
  if (!command) return false;
  for (let i = 0; i < typed.length; i++) document.execCommand("delete");
  document.execCommand(command, false, command === "formatBlock" ? "h3" : undefined);
  return true;
}

/** Keeps the headings, lists and bold words of what was copied, and nothing else of it. */
function paste(data: DataTransfer | null): void {
  const html = data?.getData("text/html") ?? "", plain = data?.getData("text/plain") ?? "";
  // This page is never shown and nothing in it runs. Only its words are read.
  const copied = html ? readBlocks(new DOMParser().parseFromString(html, "text/html").body, false) : [];
  const blocks = parseWriting(copied.length > 0 ? formatWriting(copied) : simplify(plain));
  const [only] = blocks;
  if (!only) return;
  const box = el("div");
  if (blocks.length === 1 && only.kind === "text") box.append(...only.spans.map(spanNode));
  else box.append(...drawBlocks(blocks));
  // Made from our own elements and text nodes just above, so nothing copied can be more than words. This is the only
  // way to paste that the person can undo.
  document.execCommand("insertHTML", false, box.innerHTML);
}
