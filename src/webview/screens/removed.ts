import type { CreateView, PanelContext, Route } from "../../shared/protocol";
import type { ItemRef, Plan, Rule, System, Trackable, Wire } from "../../shared/types";
import { buildText, count, findItem, findSystem, itemName, listOf, madeText, offText, problemSubtitle, problemsAbout, shortDate, systemName, systemRoute, wireSentence } from "../text";
import { addStyles, button, card, dialog, el, group, icon, liveView, mark, panel, quote, row, section, toast } from "../ui";
import { lessonList } from "./lessons";
import css from "./removed.css";

// Tests of the map load every screen outside a page.
addStyles(css);

const RULES_SHOWN = 4;
const LONG_TITLE = 70, LONG_REASON = 200;

const statusIcon = { on_hold: "pause", removed: "ban", active: "circle" } as const;
const isOff = (item: { status: string } | undefined): boolean => item !== undefined && item.status !== "active";

/** Why something is on hold or was removed, and the only way to bring it back. */
export const createRemoved: CreateView = (ctx) => {
  const here = ctx.route();
  let allRules = false;
  const view = liveView(ctx, () => {
    const { plan } = ctx.state();
    if (!plan || here.at !== "removed") return null;
    const { item: ref } = here;
    const item = findItem(plan, ref);
    if (!item || item.status === "active") return null;
    const removed = item.status === "removed";
    const title = itemName(plan, ref), long = title.length > LONG_TITLE;
    const reason = item.statusNote?.reason || "No reason was written down.";
    // Agents keep reading these, and an active system's page leaves out what belongs to a rule that is off limits.
    const learned = ref.kind === "wire" ? [] : plan.lessons.filter(({ appliesTo: to }) => to !== "game" && to.system === ref.system && (ref.kind === "system" || to.rule === ref.rule));
    const node = panel(
      {
        back: ctx, compact: true, title,
        // Several crossed-out lines are hard to read, and the line below says it was removed.
        strike: removed && !long,
        ...(ref.kind === "system" ? {} : { eyebrow: ref.kind === "rule" ? `Rule in ${systemName(plan, ref.system)}` : "Connection" }),
        subtitle: el("div", { class: "removed-when" }, icon(statusIcon[item.status], "small"), whenText(item)),
        foot: el("div", { class: "stack" },
          el("p", { class: "indent prose muted" }, removed
            ? "Claude and Codex can read this, but they can't rebuild or reopen it. Only you can, here."
            : "Claude and Codex can read this, but they can't work on it or reopen it. Only you can, here."),
          button(`Reopen this ${noun(ref)}`, () => void askToReopen(ctx, plan, ref), { wide: true })),
      },
      card(quote("Why", reason, reason.length > LONG_REASON)),
      whatItWas(ctx, plan, ref, item, allRules, () => { allRules = !allRules; view.redraw(); }),
      group(removed ? "What it affected" : "What it affects", affected(ctx, plan, ref)),
      learned.length > 0 && section("What we learned", el("div", { class: "indent" }, lessonList(ctx, learned))),
      ref.kind !== "wire" && group("Problems", problemsAbout(plan, ref).map((p) =>
        row({ lead: mark(p.kind, p.no), title: p.title, detail: problemSubtitle(plan, p), onOpen: () => ctx.go({ at: "problem", problem: p.id }) }))));
    if (long) node.classList.add("removed-long");
    return node;
  });
  return view;
};

const noun = (ref: ItemRef): string => (ref.kind === "wire" ? "connection" : ref.kind);

function whenText(item: System | Trackable): string {
  const what = item.status === "removed" ? "You removed this on purpose" : "You put this on hold";
  return item.statusNote ? `${what}, ${shortDate(item.statusNote.at)}` : what;
}

// ---------- What it was ----------

function whatItWas(ctx: PanelContext, plan: Plan, ref: ItemRef, item: System | Rule | Wire, all: boolean, toggle: () => void): HTMLElement {
  const title = item.status === "removed" ? "What it was" : "What it is";
  if (!("rules" in item)) {
    return section(title, el("div", { class: "indent stack-s" },
      "detail" in item && item.detail && el("p", { class: "prose" }, item.detail),
      el("p", { class: "prose" }, madeSentence(item, noun(ref)))));
  }
  const many = item.rules.length > RULES_SHOWN + 1;
  const shown = many && !all ? item.rules.slice(0, RULES_SHOWN) : item.rules;
  return section(title, el("div", { class: "indent stack" },
    el("div", { class: "stack-s" },
      item.summary && el("p", { class: "prose" }, item.summary),
      item.why && el("p", { class: "prose muted" }, item.why)),
    shown.length > 0 && el("ul", { class: "removed-rules", "aria-label": "Its rules" }, shown.map((rule) => el("li", null,
      el("span", { class: rule.status === "removed" ? "strike" : "" }, rule.text),
      isOff(rule) && el("div", null, button(offText(rule), () => ctx.go({ at: "removed", item: { kind: "rule", system: item.id, rule: rule.id } }), { kind: "link", small: true, key: `rule ${rule.id}` }))))),
    many && button(all ? "Show fewer rules" : `Show all ${item.rules.length} rules`, toggle, { kind: "link", key: "rules" })));
}

/** How far it had come, such as "This rule was made and tested." */
function madeSentence(item: Trackable, what: string): string {
  const removed = item.status === "removed";
  const start = `This ${what} ${removed ? "was" : "is"}`;
  if (item.build === "not_made") return removed ? `This ${what} had not been made yet.` : `${start} not made yet.`;
  if (item.build === "connected") return item.stale ? `${start} made, but changed since its test.` : `${start} made, but not tested.`;
  const { label, detail } = buildText(item);
  return `${start} made. ${[label, detail.replace(/^Passed /, "passed ")].filter(Boolean).join(", ")}.`;
}

// ---------- What it affected ----------

function affected(ctx: PanelContext, plan: Plan, ref: ItemRef): HTMLElement[] {
  const systemRow = (id: string, detail?: string): HTMLElement => {
    const system = findSystem(plan, id);
    return row({
      lead: isOff(system) ? statusIcon[system!.status] : system?.icon ?? "box", title: systemName(plan, id), key: `system ${id} ${detail ?? ""}`,
      detail: detail ?? (system && madeText(system)), strike: system?.status === "removed", dim: system?.status === "on_hold",
      ...(system ? { onOpen: () => ctx.go(systemRoute(plan, id)) } : {}),
    });
  };
  if (ref.kind === "rule") return [systemRow(ref.system)];
  if (ref.kind === "wire") {
    const wire = plan.wires.find((w) => w.id === ref.wire);
    return wire ? [systemRow(wire.from), systemRow(wire.to)] : [];
  }
  return wiresOf(plan, ref.system).map((wire) => isOff(wire)
    // It has its own date and reason, and stays off limits when the system is reopened.
    ? row({ lead: statusIcon[wire.status], title: wireSentence(plan, wire), detail: offText(wire), key: `wire ${wire.id}`, onOpen: () => ctx.go({ at: "removed", item: { kind: "wire", wire: wire.id } }) })
    : systemRow(wire.from === ref.system ? wire.to : wire.from, wireSentence(plan, wire)));
}

const wiresOf = (plan: Plan, system: string): Wire[] => plan.wires.filter((w) => w.from === system || w.to === system);

// ---------- Reopening ----------

async function askToReopen(ctx: PanelContext, plan: Plan, ref: ItemRef): Promise<void> {
  const name = itemName(plan, ref);
  const reopened = await dialog({
    title: ref.kind === "system" ? `Reopen ${name}?` : `Reopen this ${noun(ref)}?`,
    content: [
      ref.kind !== "system" && el("p", { class: "removed-name" }, name),
      el("ul", { class: "removed-effects" }, whatReopeningDoes(plan, ref).map(([lead, text]) => el("li", null, icon(lead), el("span", { class: "prose" }, text)))),
    ],
    confirm: `Reopen this ${noun(ref)}`,
    run: () => ctx.act({ do: "setStatus", item: ref, status: "active" }),
  });
  if (!reopened) return;
  // Only once the dialog has closed, because the next page cannot take focus from under it.
  const still = blockers(plan, ref);
  toast(still.length > 0 ? `Reopened. ${stillOff(still)}, so agents can't work on it yet` : "Reopened. Claude and Codex can work on it again");
  ctx.go(afterReopening(plan, ref, still[0]));
}

/** The page of what was reopened, or of what still keeps it off limits. */
function afterReopening(plan: Plan, ref: ItemRef, blocker: System | undefined): Route {
  if (blocker) return systemRoute(plan, blocker.id);
  if (ref.kind !== "wire") return { at: "system", system: ref.system };
  const wire = plan.wires.find((w) => w.id === ref.wire);
  return wire ? { at: "system", system: wire.from } : { at: "map" };
}

/** Systems that keep a rule or connection off limits even after it is reopened itself. */
function blockers(plan: Plan, ref: ItemRef): System[] {
  if (ref.kind === "system") return [];
  const wire = ref.kind === "wire" ? plan.wires.find((w) => w.id === ref.wire) : undefined;
  const ids = ref.kind === "rule" ? [ref.system] : wire ? [wire.from, wire.to] : [];
  return plan.systems.filter((s) => ids.includes(s.id) && isOff(s));
}

const stillOff = (systems: System[]): string =>
  `${listOf(systems.map((s) => s.name))} ${systems.length === 1 ? "is" : "are"} still ${[...new Set(systems.map((s) => (s.status === "removed" ? "removed" : "on hold")))].join(" or ")}`;

/** Each effect of reopening as an icon and a sentence, the most important first. */
function whatReopeningDoes(plan: Plan, ref: ItemRef): [string, string][] {
  const item = findItem(plan, ref);
  if (!item) return [];
  const rules = "rules" in item ? item.rules : [];
  const wires = ref.kind === "system" ? wiresOf(plan, ref.system) : [];
  const still = blockers(plan, ref);
  const effects: [string, string][] = [still.length > 0
    ? ["lock", `${stillOff(still)}, so Claude and Codex can't work on this until you reopen that too.`]
    : ["lock-open", "Claude and Codex can work on it again."]];

  const isMade = (part: Trackable): boolean => part.build !== "not_made";
  if (item.status === "removed") {
    const made = "rules" in item ? countParts(rules.filter(isMade), wires.filter(isMade)) : isMade(item) ? "It" : "";
    effects.push(["rotate-ccw", made ? `${made} will count as not made again, and earlier tests no longer count.` : "It starts as not made."]);
  } else if ("rules" in item ? rules.some(isMade) : isMade(item)) {
    effects.push(["circle-check", "What was already made and tested still counts."]);
  }

  const stays = [...rules.filter(isOff).map((r) => r.text), ...wires.filter(isOff).map((w) => wireSentence(plan, w))];
  if (stays.length === 1) effects.push(["ban", `"${stays[0]}" has its own date and reason, so it stays off limits until you reopen it too.`]);
  if (stays.length > 1) effects.push(["ban", `${countParts(rules.filter(isOff), wires.filter(isOff))} have their own dates and reasons, so they stay off limits until you reopen them too.`]);
  effects.push(["history", "The date and reason are cleared. To take it out again, you write a new reason."]);
  return effects;
}

/** "2 rules and 1 connection", or nothing when there are none. */
function countParts(rules: Rule[], wires: Wire[]): string {
  return listOf([rules.length > 0 && count(rules.length, "rule"), wires.length > 0 && count(wires.length, "connection")].filter((part) => part !== false));
}
