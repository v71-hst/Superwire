// The panel's entry point: messages with the extension, state, routing and the map under everything.

import { placeSystems, type Place, type Places } from "../core/layout";
import type { CreateView, HumanAction, MapRenderer, MapScene, MapTheme, PanelContext, PanelState, Route, ToExtension, ToPanel, View } from "../shared/protocol";
import type { Id, ItemRef, Plan, Problem, System } from "../shared/types";
import { createDocument } from "./screens/document";
import { createFirstRun } from "./screens/firstRun";
import { createMapPanel } from "./screens/mapPanel";
import { createNotes } from "./screens/notes";
import { createProblem } from "./screens/problem";
import { createRemoved } from "./screens/removed";
import { createSubmission } from "./screens/submission";
import { createSystem } from "./screens/system";
import { createWalkthrough } from "./screens/walkthrough";
import { askToConnect } from "./screens/wireDialogs";
import css from "./styles.css";
import { findSystem, madeText, marksOn, openProblems, routeExists, systemRoute, type MarkKind } from "./text";
import { addStyles, address, el, locate, mapView, messageOf, panel, placeholderMap, placeholderRows, toast } from "./ui";

interface VsCodeApi {
  postMessage(message: ToExtension): void;
  getState(): { route?: Route } | undefined;
  setState(state: { route: Route }): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const NARROW = 900;
const PANEL_SPACE = 360 + 2 * 16;

const screens: Record<Route["at"], CreateView> = {
  map: createMapPanel,
  problem: createProblem,
  system: createSystem,
  submission: createSubmission,
  walkthrough: createWalkthrough,
  removed: createRemoved,
  notes: createNotes,
  document: createDocument,
};

// ---------- What the map draws ----------

/** Turns the plan, and where the person is in it, into what the map should draw. */
export function buildScene(plan: Plan, route: Route, filter: MarkKind | null, places: Places = placeSystems(plan)): MapScene {
  const problems = openProblems(plan);
  const about = (p: Problem): Set<Id> => new Set(p.about.map((a) => a.system));
  const shownProblem = route.at === "problem" ? problems.find((p) => p.id === route.problem) : undefined;
  const active = shownProblem ? about(shownProblem) : new Set<Id>();
  const marked = (system: System): boolean =>
    route.at !== "map" || filter === null || (system.status === "active" && marksOn(plan, system).has(filter));

  // A problem between exactly two connected systems puts its number on their link, any other on its systems.
  // The link of a system that is on hold or removed is always dim and shows no number, so it can't carry one.
  const inPlan = new Set(plan.systems.filter((s) => s.status === "active").map((s) => s.id));
  const numberOnLink = new Map<Id, Problem>();
  for (const problem of problems) {
    const systems = about(problem);
    const wire = systems.size === 2 && [...systems].every((id) => inPlan.has(id)) && plan.wires.find((w) => w.status === "active" && systems.has(w.from) && systems.has(w.to));
    if (wire && !numberOnLink.has(wire.id)) numberOnLink.set(wire.id, problem);
  }
  const onLinks = new Set([...numberOnLink.values()].map((p) => p.id));

  // A card has room for one number: the open problem, then the kind the filter asks for, then a contradiction, as in markOf.
  const rank = (p: Problem): number => (p === shownProblem ? 0 : route.at === "map" && p.kind === filter ? 1 : p.kind === "contradicts" ? 2 : 3);
  const forCards = problems.filter((p) => !onLinks.has(p.id)).sort((a, b) => rank(a) - rank(b));

  const nodes = plan.systems.map((system): MapScene["nodes"][number] => {
    const badge = forCards.find((p) => about(p).has(system.id));
    const look = shownProblem ? (active.has(system.id) ? "active" : "dim") : !marked(system) ? "dim" : system.status === "active" ? "normal" : system.status;
    return {
      id: system.id, name: system.name, look,
      meta: madeText(system),
      icon: system.status === "on_hold" ? "pause" : system.status === "removed" ? "ban" : system.icon ?? "box",
      ...places.get(system.id)!,
      ...(badge ? { badge: { no: badge.no, kind: badge.kind } } : {}),
      ...(system.status === "removed" ? { removed: true as const } : {}),
    };
  });

  const looks = new Map(nodes.map((n) => [n.id, n.look]));
  const bright = (id: Id): boolean => looks.get(id) === "normal" || looks.get(id) === "active";
  const links = plan.wires.filter((w) => w.status !== "removed" && looks.has(w.from) && looks.has(w.to)).map((wire): MapScene["links"][number] => {
    const numbered = numberOnLink.get(wire.id);
    const problem = numbered ?? problems.find((p) => about(p).has(wire.from) && about(p).has(wire.to));
    const dim = wire.status === "on_hold" || !bright(wire.from) || !bright(wire.to);
    return {
      id: wire.id, from: wire.from, to: wire.to, label: wire.label,
      tone: dim ? "dim" : problem?.kind ?? "normal",
      // A dimmed link has no colour or shape to say which kind of problem it is, so it shows no number.
      ...(numbered && !dim ? { no: numbered.no } : {}),
    };
  });
  return { nodes, links };
}

function readTheme(): MapTheme {
  const style = getComputedStyle(document.body);
  const token = (name: string): string => style.getPropertyValue(name).trim();
  return {
    bg: token("--bg"), dot: token("--dot"), card: token("--card"), hairline: token("--hairline"), link: token("--link"),
    text: token("--text"), textMuted: token("--text-muted"),
    contradicts: token("--contradicts"), onContradicts: token("--on-colour"), lookInto: token("--look"), onLookInto: token("--on-look"),
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches || document.body.classList.contains("vscode-reduce-motion"),
  };
}

/** canvaskit.wasm is built next to this script. A host may name another address with <body data-wasm>. */
function findWasm(script: HTMLScriptElement | null): string {
  return document.body.dataset["wasm"] ?? new URL("canvaskit.wasm", script?.src || location.href).href;
}

// ---------- The panel ----------

interface Visit {
  route: Route;
  /** Which control had focus and how far lists were scrolled, so Back returns to the same spot. */
  focus: ReturnType<typeof address>;
  scrolls: Map<string, number>;
  /** The whole page scrolls when the tab is narrow. */
  pageScroll: number;
}

function start(): void {
  const script = document.currentScript instanceof HTMLScriptElement ? document.currentScript : null;
  const vscode = acquireVsCodeApi();
  const waiting = new Map<number, { resolve(note?: string): void; reject(error: Error): void }>();
  const listeners = new Set<() => void>();
  const history: Visit[] = [];
  let nextId = 1;
  let state: PanelState | null = null;
  let route: Route = vscode.getState()?.route ?? { at: "map" };
  let view: View | null = null;
  let viewIsFirstRun = false;
  let map: MapRenderer | null = null;
  let mapAsked = false;
  /** True while the map shows what a problem is about instead of what the person last looked at. */
  let mapMoved = false;
  /** Where every card is, so cards nobody saved a place for stay put while this tab is open. */
  let places: Places = new Map();
  /** Cards dropped in a place that is not saved yet. */
  const dropped = new Map<Id, Place>();

  addStyles(css);
  // The screens added theirs when they were imported. The shared styles go first, so a screen can override them.
  document.adoptedStyleSheets = [...document.adoptedStyleSheets.slice(-1), ...document.adoptedStyleSheets.slice(0, -1)];
  const canvas = el("canvas", { class: "map", "aria-hidden": true });
  const host = el("main", { class: "screens" });
  const app = el("div", { class: "app" }, canvas, host);
  document.body.append(app);

  const ctx: PanelContext = {
    state() {
      if (!state) throw new Error("The plan has not loaded yet.");
      return state;
    },
    route: () => route,
    go(next) {
      if (sameRoute(next, route)) return;
      history.push(leave());
      if (next.at === "map") history.length = 0;
      enter(next);
    },
    back() {
      const plan = state?.plan;
      let visit = history.pop();
      while (visit && plan && (!routeExists(plan, visit.route) || sameRoute(visit.route, route))) visit = history.pop();
      if (visit || route.at !== "map") enter(visit?.route ?? { at: "map" }, visit);
    },
    act(action: HumanAction) {
      const id = nextId++;
      return new Promise<string | undefined>((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        vscode.postMessage({ type: "action", id, action });
      });
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  function leave(): Visit {
    const active = document.activeElement;
    const scrolls = new Map([...host.querySelectorAll<HTMLElement>("[data-scroll]")].map((n) => [n.dataset["key"] ?? "", n.scrollTop]));
    return { route, scrolls, pageScroll: host.scrollTop, focus: active instanceof HTMLElement && host.contains(active) ? address(host, active) : null };
  }

  function enter(next: Route, visit?: Visit): void {
    route = next;
    vscode.setState({ route });
    for (const listener of [...listeners]) listener();
    mount();
    updateMap();
    const shown = systemsShown();
    if (shown.length > 0) mapView.focus(shown);
    else if (route.at === "map" && mapMoved) mapView.fit();
    mapMoved = shown.length > 0 || (mapMoved && route.at !== "map");
    for (const node of host.querySelectorAll<HTMLElement>("[data-scroll]")) node.scrollTop = visit?.scrolls.get(node.dataset["key"] ?? "") ?? 0;
    host.scrollTop = visit?.pageScroll ?? 0;
    // Moving focus to the title tells a screen reader that the page changed, and starts Tab from the top.
    (locate(host, visit?.focus ?? null) ?? host.querySelector<HTMLElement>("h1"))?.focus({ preventScroll: true });
  }

  /** The systems the current route wants in view, if it has any. */
  function systemsShown(): Id[] {
    const plan = state?.plan, here = route;
    if (here.at === "problem") {
      const about = plan?.problems.find((p) => p.id === here.problem)?.about ?? [];
      return [...new Set(about.map((a) => a.system))];
    }
    if (here.at !== "removed") return [];
    const item: ItemRef = here.item;
    if (item.kind !== "wire") return [item.system];
    const wire = plan?.wires.find((w) => w.id === item.wire);
    return wire ? [wire.from, wire.to] : [];
  }

  function mount(): void {
    view?.dispose();
    viewIsFirstRun = state?.plan === null;
    view = (viewIsFirstRun ? createFirstRun : screens[route.at])(ctx);
    host.replaceChildren(view.element);
  }

  function receive(next: PanelState): void {
    const first = state === null;
    state = next;
    const plan = next.plan;
    if (first && plan && !routeExists(plan, route)) route = { at: "map" };
    if (first || viewIsFirstRun !== (plan === null)) mount();
    else for (const listener of [...listeners]) listener();
    updateMap();
    if (plan && !mapAsked) void openMap();
    leaveIfGone();
  }

  /** What the person was looking at may leave the plan. A screen that caused it moves on by itself first. */
  function leaveIfGone(): void {
    setTimeout(() => {
      if (waiting.size === 0 && state?.plan && !routeExists(state.plan, route)) ctx.back();
    }, 400);
  }

  // ---------- Map ----------

  async function openMap(): Promise<void> {
    mapAsked = true;
    try {
      const { createMapRenderer } = await import("./map/renderer");
      map = await createMapRenderer(canvas, findWasm(script));
    } catch (error) {
      console.error(error);
      toast("The map could not be drawn. Everything is still in the list, or close this tab and open the map again.", { kind: "error" });
      return;
    }
    map.setTheme(readTheme());
    setInset();
    updateMap();
    map.onSelect((hit) => {
      const plan = state?.plan;
      if (!plan || !hit) return;
      if ("node" in hit) return ctx.go(systemRoute(plan, hit.node));
      const wire = plan.wires.find((w) => w.id === hit.link);
      if (!wire) return;
      const no = currentScene(plan).links.find((l) => l.id === wire.id)?.no;
      const problem = openProblems(plan).find((p) => p.no === no);
      ctx.go(problem ? { at: "problem", problem: problem.id } : systemRoute(plan, wire.from));
    });
    map.onMove((system, x, y) => void saveMove(system, { x, y }));
    map.onConnect(connect);
    mapView.connect({ fit: () => map?.fit(), focus: (ids) => map?.focus(ids) });
    map.fit();
    // The renderer swaps the canvas for a new one when WebGL does not work, so it is looked up again.
    app.querySelector("canvas")?.classList.add("ready");
  }

  function updateMap(): void {
    if (!map || !state?.plan) return;
    places = placeSystems(state.plan, places);
    map.setScene(currentScene(state.plan));
  }

  const currentScene = (plan: Plan): MapScene => buildScene(plan, route, mapView.filter(), new Map([...places, ...dropped]));

  /** Keeps a card where it was dropped until the saved plan comes back, or puts it back if saving failed. */
  async function saveMove(system: Id, place: Place): Promise<void> {
    dropped.set(system, place);
    // Hands the card's place over from the renderer, which would hold it for a while even after a failure.
    updateMap();
    try {
      await ctx.act({ do: "move", system, ...place });
    } catch (error) {
      toast(messageOf(error), { kind: "error" });
    }
    // Unless it was dropped somewhere else in the meantime.
    if (dropped.get(system) !== place) return;
    dropped.delete(system);
    updateMap();
  }

  function setInset(): void {
    map?.setInset(innerWidth < NARROW ? 0 : PANEL_SPACE);
  }

  function connect(from: Id, to: Id): void {
    const plan = state?.plan;
    if (!plan || from === to) return;
    const off = [from, to].map((id) => findSystem(plan, id)).find((s) => s?.status !== "active");
    if (off) return toast(`${off.name} is on hold or removed. Reopen it before connecting it.`, { kind: "error" });
    void askToConnect(ctx, from, to);
  }

  // ---------- Events ----------

  window.addEventListener("message", (event: MessageEvent<ToPanel>) => {
    const message = event.data;
    if (message.type === "state") return receive(message.state);
    if (message.type === "go") {
      // An open question may hold half-typed words, so it is answered first.
      if (state?.plan && routeExists(state.plan, message.route) && !document.querySelector("dialog[open]")) ctx.go(message.route);
      return;
    }
    if (message.type !== "result") return;
    const call = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.ok) call?.resolve(message.note);
    else call?.reject(new Error(message.message));
    leaveIfGone();
  });

  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || document.querySelector("dialog[open], .menu")) return;
    const active = document.activeElement;
    const typing = active instanceof HTMLTextAreaElement || (active instanceof HTMLElement && active.isContentEditable)
      || active instanceof HTMLSelectElement
      || (active instanceof HTMLInputElement && active.type !== "radio" && active.type !== "checkbox");
    if (event.key === "Escape") {
      // The first Escape leaves a text field, the next one goes back.
      if (typing) active.blur();
      else ctx.back();
    } else if (event.key === "/" && !typing && !event.ctrlKey && !event.metaKey && !event.altKey && state?.plan) {
      event.preventDefault();
      if (!host.querySelector("[data-search]")) ctx.go({ at: "map" });
      const search = host.querySelector<HTMLElement>("[data-search]");
      // The document has a button that opens its search.
      if (search instanceof HTMLButtonElement) search.click();
      else search?.focus();
    }
  });

  const retheme = (): void => map?.setTheme(readTheme());
  new MutationObserver(retheme).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", retheme);
  addEventListener("resize", setInset);
  mapView.onFilter(updateMap);

  setTimeout(() => {
    if (!state) host.replaceChildren(el("div", { class: "screen" },
      panel({ title: "Opening your plan", foot: "Claude and Codex can connect once it's open", footStyle: "quiet" }, placeholderRows(3)), placeholderMap()));
  }, 200);
  vscode.postMessage({ type: "ready" });
}

const sameRoute = (a: Route, b: Route): boolean => JSON.stringify(a) === JSON.stringify(b);

if (typeof document !== "undefined") start();
