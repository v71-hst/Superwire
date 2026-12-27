// Finds gaps and clashes in the design. Reads plan data only, and would rather miss one than raise a false one.
// Problem keys are built from ids, never from wording, so rewording a rule does not raise its problem again.
import { slug } from "./changes";
import type { FoundProblem, Id, Iso, Plan, Problem, Rule, RuleRef, RunChecks, Status, Store, System, Wire } from "../shared/types";

export const runChecks: RunChecks = (plan) => [
  ...needLoops(plan),
  ...shipNeedsLater(plan),
  ...offLimitsTargets(plan),
  ...numberClashes(plan),
  ...oppositeEffects(plan),
  ...openLimits(plan),
  ...missingSteps(plan),
  ...emptySystems(plan),
];

// ---------- Connections ----------

function needLoops(plan: Plan): FoundProblem[] {
  const systems = activeSystems(plan);
  const needs = new Map<Id, Id[]>();
  for (const wire of activeWires(plan)) {
    if (wire.effect === "needs" && systems.has(wire.to)) push(needs, wire.from, wire.to);
  }
  const reported = new Set<Id>();
  const found: FoundProblem[] = [];
  for (const start of [...needs.keys()].sort()) {
    const loop = shortestLoop(needs, start);
    if (!loop || loop.some((id) => reported.has(id))) continue;
    loop.forEach((id) => reported.add(id));
    const names = loop.map((id) => systems.get(id)?.name ?? id);
    const steps = names.map((name, i) => `${name} needs ${names[(i + 1) % names.length]}`);
    found.push({
      key: `loop:${[...loop].sort().join("+")}`,
      kind: "contradicts",
      title: names.length === 2 ? `${list(names)} each need the other first` : `${list(names)} all wait on each other`,
      detail: `${list(steps)}. A new player could never start ${names.length === 2 ? "either" : "any"} of them. One has to work without the next.`,
      about: loop.map((system) => ({ system })),
      options: [],
    });
  }
  return found;
}

function shortestLoop(needs: Map<Id, Id[]>, start: Id): Id[] | null {
  const seen = new Set<Id>([start]);
  const paths: Id[][] = [[start]];
  for (const path of paths) {
    for (const next of needs.get(path.at(-1) ?? start) ?? []) {
      if (next === start && path.length > 1) return path;
      if (seen.has(next)) continue;
      seen.add(next);
      paths.push([...path, next]);
    }
  }
  return null;
}

function shipNeedsLater(plan: Plan): FoundProblem[] {
  const systems = activeSystems(plan);
  const found = new Map<string, FoundProblem>();
  for (const wire of activeWires(plan)) {
    const from = systems.get(wire.from);
    const to = systems.get(wire.to);
    if (wire.effect !== "needs" || from?.when !== "ship" || to?.when !== "later") continue;
    const key = `ship-needs-later:${from.id}>${to.id}`;
    found.set(key, {
      key,
      kind: "contradicts",
      title: `${from.name} ships before ${to.name}, which it needs`,
      detail: `${from.name} is planned for the first release and needs ${to.name}, but ${to.name} is planned for later.`,
      about: [{ system: from.id }, { system: to.id }],
      options: [
        {
          label: `Ship ${to.name} too`,
          result: `${to.name} moves into the first release.`,
          changes: [{ type: "edit_system", system: to.id, when: "ship" }],
        },
        {
          label: `Move ${from.name} to later`,
          result: `${from.name} waits until ${to.name} is ready.`,
          changes: [{ type: "edit_system", system: from.id, when: "later" }],
        },
      ],
    });
  }
  return [...found.values()];
}

/** One problem per system that was taken out, however many others still lead to it. */
function offLimitsTargets(plan: Plan): FoundProblem[] {
  const byId = new Map(plan.systems.map((s) => [s.id, s]));
  const leading = new Map<Id, { from: System; wire: Wire }[]>();
  for (const wire of activeWires(plan)) {
    const from = byId.get(wire.from);
    const to = byId.get(wire.to);
    if (from?.status !== "active" || to?.status === "active") continue;
    // Something planned for later can wait for a paused system.
    if (to?.status === "on_hold" && from.when === "later") continue;
    push(leading, wire.to, { from, wire });
  }
  return [...leading].map(([id, uses]) => {
    const target = byId.get(id);
    const name = target?.name ?? id;
    const froms = unique(uses.map((use) => use.from));
    const state = !target ? "is not in the plan" : STATE_WORDS[target.status];
    const links = uses.map(({ from, wire }) => `${from.name} "${wire.label}" ${name}`);
    const why = target?.statusNote ? ` ${name} ${offWords(target)}` : "";
    return {
      key: `off-limits:${id}:${target?.status ?? "missing"}`,
      kind: target?.status === "on_hold" ? "look_into" : "contradicts",
      title: `${name} ${state}, but ${list(froms.map((s) => s.name))} still ${froms.length > 1 ? "lead" : "leads"} to it`,
      detail: `The plan still says ${list(links)}.${why} Take ${uses.length > 1 ? "those connections" : "that connection"} out${target ? `, or bring ${name} back` : ""}.`,
      about: [...froms.map((s) => ({ system: s.id })), ...(target ? [{ system: id }] : [])],
      options: [],
    };
  });
}

const OPPOSITES = [
  { effects: ["boosts", "limits"], verbs: ["boost", "limit"] },
  { effects: ["gives", "costs"], verbs: ["give", "cost"] },
] as const;

function oppositeEffects(plan: Plan): FoundProblem[] {
  const systems = activeSystems(plan);
  const pairs = new Map<string, Wire[]>();
  for (const wire of activeWires(plan)) {
    if (systems.has(wire.from) && systems.has(wire.to)) push(pairs, `${wire.from}>${wire.to}`, wire);
  }
  const found: FoundProblem[] = [];
  for (const [pair, wires] of pairs) {
    for (const { effects: [one, other], verbs } of OPPOSITES) {
      const a = wires.find((w) => w.effect === one);
      const b = wires.find((w) => w.effect === other);
      const from = a && systems.get(a.from);
      const to = a && systems.get(a.to);
      if (!b || !from || !to) continue;
      found.push({
        key: `opposite:${pair}:${one}+${other}`,
        // Both can be meant, such as a boost that has a ceiling.
        kind: "look_into",
        title: `Should ${from.name} ${verbs.join(" or ")} ${to.name}?`,
        detail: `The plan has ${from.name} pulling ${to.name} in opposite directions: "${a.label}" and "${b.label}". Keep one, or say when each one applies.`,
        about: [{ system: from.id }, { system: to.id }],
        options: [],
      });
    }
  }
  return found;
}

// ---------- Gaps ----------

/** Systems planned for later are expected to be empty still. */
function emptySystems(plan: Plan): FoundProblem[] {
  const systems = [...activeSystems(plan).values()];
  const wired = new Set(plan.wires.filter((w) => w.status !== "removed").flatMap((w) => [w.from, w.to]));
  return systems.filter((s) => s.when === "ship").flatMap((system): FoundProblem[] => {
    const about = [{ system: system.id }];
    if (!system.rules.some((rule) => rule.status !== "removed")) {
      return [{
        key: `no-rules:${system.id}`, kind: "look_into", about, options: [],
        title: `How does ${system.name} work?`,
        detail: `${system.name} is planned for the first release but has no rules yet, so nobody knows what to make.`,
      }];
    }
    if (systems.length > 1 && !wired.has(system.id)) {
      return [{
        key: `no-wires:${system.id}`, kind: "look_into", about, options: [],
        title: `What does ${system.name} do for the rest of the game?`,
        detail: `${system.name} is not connected to any other system, so nothing leads players to it and it changes nothing else.`,
      }];
    }
    return [];
  });
}

function missingSteps(plan: Plan): FoundProblem[] {
  const found = new Map<string, FoundProblem>();
  for (const walk of plan.walkthroughs) {
    for (let i = 0; i + 1 < walk.steps.length; i++) {
      const problem = missingStep(plan, walk, i);
      if (problem && !found.has(problem.key)) found.set(problem.key, problem);
    }
  }
  return [...found.values()];
}

/** The problem between step i and the one after it, if nothing connects them. A paused connection is a decision, not a gap. */
export function missingStep(plan: Plan, walk: { name: string; steps: { system: Id }[] }, i: number): FoundProblem | null {
  const systems = activeSystems(plan);
  const from = systems.get(walk.steps[i]?.system ?? "");
  const to = systems.get(walk.steps[i + 1]?.system ?? "");
  if (!from || !to || from === to) return null;
  if (wiresBetween(plan, from.id, to.id).some((w) => w.status !== "removed")) return null;
  return {
    key: `no-step:${[from.id, to.id].sort().join("+")}`,
    kind: "look_into",
    title: `How do players get from ${from.name} to ${to.name}?`,
    detail: `"${walk.name}" goes straight from ${from.name} to ${to.name}, but nothing in the plan connects them. Connect them, or add the step in between.`,
    about: [{ system: from.id }, { system: to.id }],
    options: [],
  };
}

/** Forward ones first. Players also walk against an arrow: "Eggs cost Coins" is a step from Coins to Eggs. */
export function wiresBetween(plan: Plan, from: Id, to: Id): Wire[] {
  return [
    ...plan.wires.filter((w) => w.from === from && w.to === to),
    ...plan.wires.filter((w) => w.from === to && w.to === from),
  ];
}

// ---------- Two rules, two numbers ----------

interface RuleAt { system: System; rule: Rule }

interface Amount {
  value: number;
  unit: string;
  raw: string;
  /** The word after it, such as "pet" in "3 pets". */
  counts: string;
  /** Part of a condition, such as "after 5 wins". Different conditions are milestones, not a clash. */
  condition: boolean;
  /** An unlock condition. Things unlock once, so two of them may clash. */
  unlock: boolean;
}

interface Reading extends RuleAt {
  /** The words that carry meaning, in order, with "#" where an amount was. */
  words: string[];
  amounts: Amount[];
  isCap: boolean;
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const FILLER = new Set(["a", "an", "the", "player", "person", "user", "you", "your", "they", "their", "them", "everyone", "can", "may", "be", "is", "are", "will"]);
/** "Zone 2" and "zone 3" are two places, not two values for one thing. */
const NUMBERED = new Set(["zone", "level", "tier", "stage", "day", "week", "world", "wave", "rank", "step", "act", "chapter", "floor", "lane", "slot", "team", "round", "season", "area", "island", "phase", "part", "type", "option", "number", "no", "star", "grade", "map", "quest", "room"]);
const CONDITION = new Set(["after", "when", "if", "once", "with", "without", "while", "until", "before", "during", "reach", "reaching", "collect", "win", "beat", "catch", "defeat", "having", "at", "over", "under", "above", "below"]);
/** How many words can stand between a condition and its amount, as in "if your bag has 5 pets". */
const CONDITION_REACH = 2;
/** "Capped at 5" and "starts with 5" set a value; "at 5 wins" is a condition. */
const SETS_VALUE = new Set(["cap", "start", "begin", "limit", "max", "set", "come", "stay", "stop"]);
const MILESTONE = new Set(["milestone", "badge", "achievement", "trophy"]);
const REWARD = new Set(["give", "get", "earn", "unlock", "grant", "reward"]);

function numberClashes(plan: Plan): FoundProblem[] {
  const names = [...activeSystems(plan).values()].map((s) => stems(s.name));
  const groups = new Map<string, Reading[]>();
  for (const system of activeSystems(plan).values()) {
    for (const rule of activeRules(system)) {
      const reading = readRule({ system, rule }, names);
      if (reading) push(groups, [...reading.words].sort().join(" "), reading);
    }
  }
  const found: FoundProblem[] = [];
  for (const group of groups.values()) {
    // Each rule is held against the first one it clashes with, so three rules make two problems, not three.
    group.forEach((b, i) => {
      for (const a of group.slice(0, i)) {
        const clash = compare(a, b, names);
        if (!clash) continue;
        found.push(clash);
        break;
      }
    });
  }
  return found;
}

function readRule(at: RuleAt, names: string[][]): Reading | null {
  const plain = at.rule.text.toLowerCase().replace(/['’]/g, "").replace(/×/g, "x");
  const text = plain
    .replace(/\b(?:each|every|per) (?=(?:player|person|user)\b)/g, "")
    .replace(/\b(?:cant|cannot|can not|never|not|no)\b([^.]*?)\bmore than\b/g, "$1")
    .replace(/\b(?:up to|at most|a max(?:imum)? of|max(?:imum)?|exactly|only|a total of)\b/g, " ")
    .replace(/\bx(?=\d)([\d.,]*\d)/g, "$1x");
  const words: string[] = [];
  const amounts: Amount[] = [];
  /** Words left in which an amount still belongs to the last condition word. */
  let reach = 0;
  let previous = "";
  for (const [token] of text.matchAll(/\d+-\p{L}+|\d+(?:,\d{3})*(?:\.\d+)?\s?%|\d+(?:,\d{3})*(?:\.\d+)?\p{L}*|\p{L}[\p{L}\d]*|[,.;:]/gu)) {
    if (/^[,.;:]$/.test(token)) {
      reach = 0;
      previous = "";
      continue;
    }
    const amount = readAmount(token);
    if (amount) {
      const condition = reach > 0;
      const unlock = words.includes("unlock") || words.includes("open");
      const labelled = NUMBERED.has(previous) || names.some((name) => name.length === 1 && name[0] === previous);
      if (labelled && !(unlock && condition)) {
        words.push(`${words.pop() ?? ""}${amount.value}`);
      } else {
        words.push("#");
        amounts.push({ ...amount, counts: "", condition, unlock });
      }
      reach = 0;
      previous = "#";
    } else {
      const word = stem(token);
      const starts = CONDITION.has(token) && !SETS_VALUE.has(previous);
      previous = word;
      if (starts) reach = CONDITION_REACH + 1;
      else if (!FILLER.has(word)) reach--;
      if (FILLER.has(word)) continue;
      const last = amounts.at(-1);
      if (last && words.at(-1) === "#") last.counts = word;
      words.push(word);
    }
  }
  const isCap = /\b(?:up to|at most|max(?:imum)?|more than|limit(?:ed)?|cap(?:ped)?|can)\b/.test(plain);
  // "100 coins" alone does not say what costs that much, but "max 100 coins" does say something.
  if (amounts.length === 0 || new Set(words.filter((w) => w !== "#")).size < (isCap ? 1 : 2)) return null;
  if (words.some((w) => MILESTONE.has(w))) return null;
  // "10 wins give a trophy" is one of a list; "3 pets can be equipped" is not.
  if (words[0] === "#" && words.some((w) => REWARD.has(w)) && amounts[0]) amounts[0].condition = true;
  return { ...at, words, amounts, isCap };
}

function readAmount(token: string): Pick<Amount, "value" | "unit" | "raw"> | null {
  const word = NUMBER_WORDS.indexOf(token);
  if (word >= 0) return { value: word, unit: "", raw: token };
  const [, digits, unit = ""] = /^([\d.,]+)\s?(%|\p{L}*)$/u.exec(token) ?? [];
  // "3rd" is a place in a row, not an amount.
  if (!digits || /^(?:st|nd|rd|th)$/.test(unit)) return null;
  const value = Number(digits.replace(/,/g, ""));
  return unit === "k" ? { value: value * 1000, unit: "", raw: token } : { value, unit, raw: token };
}

function compare(a: Reading, b: Reading, names: string[][]): FoundProblem | null {
  if (a.amounts.length !== b.amounts.length) return null;
  const pairs = a.amounts.flatMap((amount, i) => {
    const other = b.amounts[i];
    return other ? [[amount, other] as const] : [];
  });
  if (pairs.some(([x, y]) => x.unit !== y.unit)) return null;
  const different = pairs.filter(([x, y]) => x.value !== y.value);
  const [clash] = different;
  // Two or more differences usually mean two rows of a list, such as "level 5 gives 10".
  if (!clash || different.length > 1) return null;
  const [x, y] = clash;
  if ([x, y].some((amount) => amount.condition && !amount.unlock)) return null;
  // "Up to 5" and "3" can both be true.
  if (a.isCap !== b.isCap && (a.isCap ? y.value <= x.value : x.value <= y.value)) return null;

  const sameOrder = a.words.join(" ") === b.words.join(" ");
  if (!sameOrder && pairs.some(([p, q]) => p.counts !== q.counts)) return null;
  const sameSystem = a.system.id === b.system.id;
  if (!sameSystem && !namesItsSubject(a, x, [a, b], names)) return null;

  const certain = sameSystem && sameOrder && !x.condition && !y.condition;
  const [first, second] = [says(a), says(b)];
  return {
    key: `numbers:${[ruleKey(a), ruleKey(b)].sort().join("+")}`,
    kind: certain ? "contradicts" : "look_into",
    title: `${sameSystem ? `Two rules in ${a.system.name}` : `${a.system.name} and ${b.system.name}`} disagree: ${x.raw} or ${y.raw}?`,
    detail: `${first} ${second} ${certain ? "Only one of them can be right." : "They look like the same thing with two different numbers."}`,
    about: [ruleRef(a), ruleRef(b)],
    options: [useRule(a, b), useRule(b, a)],
  };
}

/** "Costs 100 coins" means something else in every system, so rules in two systems must name what they are about. */
function namesItsSubject(a: Reading, amount: Amount, pair: Reading[], names: string[][]): boolean {
  const before = a.words.slice(0, a.words.indexOf("#"));
  if (names.some((name) => includesRun(before, name))) return true;
  return a.isCap && pair.some(({ system }) => stems(system.name).at(-1) === amount.counts);
}

/** Copies the whole sentence, so the grammar stays right whatever the numbers are. */
function useRule(keep: Reading, change: Reading): Problem["options"][number] {
  return {
    label: quote(keep.rule.text),
    result: keep.system.id === change.system.id ? "The other rule changes to say the same." : `${change.system.name} changes to say the same.`,
    changes: [{ type: "edit_rule", ...ruleRef(change), text: keep.rule.text }],
  };
}

// ---------- A limit nobody planned for ----------

const AMOUNT = `(\\d+(?:,\\d{3})*|${NUMBER_WORDS.slice(1).join("|")})\\b(?!%)`;
const AT_MOST = "(?:up to|at most|a max(?:imum)? of|max(?:imum)?|no more than|only|a total of)";
const LIMITS = [
  `\\b(?:holds?|carry|carries|stores?|fits?|contains?)\\b(?: ${AT_MOST})* ${AMOUNT}`,
  `\\b(?:have|has|own|owns)\\b(?: ${AT_MOST})+ ${AMOUNT}`,
  `\\b(?:cant|cannot|never|not)\\b[^.]*\\b(?:hold|carry|store|have|own|keep)\\b more than ${AMOUNT}`,
  `\\b(?:max(?:imum)?|limit|cap|capped|limited|capacity|room|space)\\b(?: (?:is|of|at|to|for|out))* ${AMOUNT}`,
].map((source) => new RegExp(source));
/** Limits on using things, on how fast they come, or for one moment only. None of them stops you from being given more. */
const OTHER_LIMIT = /\b(?:equip\w*|wear\w*|worn|active|follow\w*|summon\w*|deploy\w*|team|party|squad|trad(?:e|es|ed|ing)|offer|battle|fight|per|each|every|daily|days?|hours?|minutes?|seconds?|rounds?|after|when|if|during|while|reset\w*|rebirths?|start\w*)\b/;
const AT_ONCE = /\bat (?:once|a time|the same time)\b/;
const CONTAINERS = new Set(["bag", "backpack", "inventory", "storage", "wallet", "bank", "vault", "stash", "pouch"]);
const ANY_ITEM = new Set(["item", "thing", "unit", "slot", "piece", "total"]);
const PHRASE_END = /[.,;:()]| (?:in|at|from|for|and|or|but|when|if|unless|before|until|with|to|on|by|as|so|than|max|maximum|total)\b/;
const SAYS_WHAT_HAPPENS = new RegExp([
  "\\bfull\\b(?! (?:price|refund|speed|health|screen|moon|game|set|list))",
  "\\b(?:overflow\\w*|excess|surplus|left ?over|extras|(?:any|all|the) extra|lost|discard\\w*|wasted?|blocked|blocks|refus\\w*|stops?|replac\\w*|swap\\w*|mailbox|make room|free up)\\b",
  "\\bauto(?:matically)?[ -]?(?:sell|sold|delete|release|convert)\\w*",
  "\\b(?:no|enough|without|out of)(?: more)? (?:room|space)\\b",
  "\\b(?:at|over|past|beyond|above|hit|hits|hitting|reach|reaches|reached|reaching) (?:(?:the|that|this|their|your|its) )?(?:\\w+ )?(?:limit|cap|max|maximum|capacity)\\b",
].join("|"));

function openLimits(plan: Plan): FoundProblem[] {
  const systems = activeSystems(plan);
  const names = [...systems.values()].map((system): SystemName => ({ system, name: stems(system.name) }));
  const found: FoundProblem[] = [];
  for (const own of names) {
    const { system } = own;
    for (const rule of activeRules(system)) {
      const limit = readLimit(rule.text);
      const target = limit && limitedSystem(limit, own, names);
      if (!target) continue;
      const wires = activeWires(plan).filter((w) => w.to === target.id && w.from !== target.id && (w.effect === "gives" || w.effect === "turns_into"));
      const givers = unique(wires.flatMap((w) => systems.get(w.from) ?? []));
      // "An egg holds 1 pet" is what an egg gives, not a limit on pets.
      const aboutGiver = givers.some((g) => g === system || includesRun(limit.before, stems(g.name)));
      if (givers.length === 0 || aboutGiver) continue;
      if (saysWhatHappens(plan, unique([system, target, ...givers]), wires, rule, limit.raw)) continue;
      found.push(openLimit(system, rule, target, givers));
    }
  }
  return found;
}

function openLimit(system: System, rule: Rule, target: System, givers: System[]): FoundProblem {
  const names = list(givers.map((g) => g.name));
  const answer = (label: string, result: string, text: string): Problem["options"][number] => ({
    label,
    result,
    changes: [{ type: "add_rule", system: system.id, id: slug(text, system.rules.map((r) => r.id)), text }],
  });
  return {
    key: `limit:${system.id}/${rule.id}`,
    kind: "look_into",
    title: `What if there is no room for more ${target.name}?`,
    detail: `${says({ system, rule })} ${names} can still give more, and no rule says what happens then.`,
    // Only systems, no rule: a person's own answer replaces the first rule named here, and the limit itself has to stay.
    about: unique([system, target, ...givers]).map((s) => ({ system: s.id })),
    options: [
      answer("Stop until there is room", `${names} can't give more until the player makes room.`, `At the limit, ${names} can't give more ${target.name} until there is room`),
      answer("The extra is lost", `${names} still work, but the player gets nothing extra.`, `At the limit, any extra ${target.name} from ${names} are lost`),
    ],
  };
}

interface SystemName { system: System; name: string[] }
interface Limit { raw: string; before: string[]; counts: string[] }

function readLimit(ruleText: string): Limit | null {
  const text = ruleText.toLowerCase().replace(/['’]/g, "").replace(/\b(?:each|every|per) (?:player|person)\b/g, "player");
  if (OTHER_LIMIT.test(text)) return null;
  for (const [i, pattern] of LIMITS.entries()) {
    const match = pattern.exec(text);
    const raw = match?.[1];
    if (!match || !raw) continue;
    if (i > 0 && AT_ONCE.test(text)) return null;
    const after = text.slice(match.index + match[0].length);
    const counts = stems(after.split(PHRASE_END)[0] ?? "");
    return { raw, before: stems(text.slice(0, match.index)).filter((w) => !FILLER.has(w) && !/^(?:only|always|just|there)$/.test(w)), counts };
  }
  return null;
}

/** Which system a limit is about, or null when that is not plain from the words. */
function limitedSystem(limit: Limit, own: SystemName, all: SystemName[]): System | null {
  const last = limit.counts.at(-1);
  const subject = limit.before.at(-1);
  const isStore = subject !== undefined && (CONTAINERS.has(subject) || endsWith(limit.before, own.name));
  if (last === undefined || ANY_ITEM.has(last)) return isStore ? own.system : null;

  const target = [own, ...all].find(({ name }) => endsWith(limit.counts, name))
    // "Holds 50 pets" inside a system called "Pet bag".
    ?? (own.name.includes(last) ? own : undefined);
  // "A chest holds 100 coins" is about one chest, not about how many coins a player can have.
  return target && (subject === undefined || isStore || endsWith(limit.before, target.name)) ? target.system : null;
}

function saysWhatHappens(plan: Plan, systems: System[], wires: Wire[], limitRule: Rule, raw: string): boolean {
  const others = systems.flatMap((s) => s.rules).filter((r) => r.status !== "removed" && r !== limitRule).map((r) => r.text);
  const texts = [limitRule.text, ...others, ...plan.game.rules, ...wires.flatMap((w) => w.detail ?? [])];
  if (texts.some((text) => SAYS_WHAT_HAPPENS.test(text.toLowerCase()))) return true;
  const atThatNumber = new RegExp(`\\b(?:when|if|once|after|at|over|past|beyond|above|reach\\w*)\\b[^.]*\\b${raw}\\b`, "i");
  return others.some((text) => atThatNumber.test(text));
}

// ---------- Keeping stored problems in step ----------

/** The answer on a problem that went away by itself. Nobody decided anything, so it may come back. */
const CLEARED = "The plan changed, so this is no longer a problem";
const SETTLED_FILE = "settled-checks.json";
/** The rules as they were when a person settled a problem, by problem id. */
type SettledRules = Record<Id, { at: Iso; rules: Record<string, string> }>;

/**
 * Saves what the checks find as numbered problems. Writes nothing when nothing changed, because every
 * write triggers the next run.
 */
export async function syncProblems(store: Store, now: () => Date = () => new Date()): Promise<void> {
  if (!(await store.exists())) return;
  const settled = await store.readLocal<SettledRules>(SETTLED_FILE, {});
  const at = now().toISOString();
  let plan = await store.load();
  if (renumber(structuredClone(plan))) {
    await store.update((draft) => void renumber(draft));
    plan = await store.load();
  }
  if (reconcile(structuredClone(plan), settled, at)) {
    await store.update((draft) => void reconcile(draft, settled, at));
    plan = await store.load();
  }
  const next = settledRules(plan, settled);
  if (!same(next, settled)) await store.writeLocal(SETTLED_FILE, next);
}

/**
 * Two people can each open a problem with the same number, and Git brings both together. One of them has to change.
 * Which one depends only on the ids, so everyone's SuperWire picks the same and their plans stay equal.
 */
function renumber(draft: Plan): boolean {
  const used = new Set<number>();
  const clashing = [...draft.problems].sort((a, b) => (a.id < b.id ? -1 : 1)).filter(({ no }) => used.size === used.add(no).size);
  let no = Math.max(0, ...used);
  for (const problem of clashing) problem.no = ++no;
  return clashing.length > 0;
}

/** Edits the draft and says whether anything changed. */
function reconcile(draft: Plan, settled: SettledRules, at: Iso): boolean {
  let changed = false;
  const found = new Map(runChecks(draft).map((problem) => [problem.key, problem]));
  for (const problem of draft.problems) {
    if (problem.source !== "check" || problem.key === undefined) continue;
    const match = found.get(problem.key);
    found.delete(problem.key);
    if (!match) {
      if (problem.status === "settled") continue;
      problem.status = "settled";
      problem.settled = { at, answer: CLEARED };
      changed = true;
      continue;
    }
    if (problem.status === "settled") {
      if (!mayReopen(draft, problem, settled)) continue;
      problem.status = "open";
      delete problem.settled;
      changed = true;
    }
    const { kind, title, detail, about, options } = match;
    const fresh = { kind, title, detail, about, options };
    if (same(fresh, { kind: problem.kind, title: problem.title, detail: problem.detail, about: problem.about, options: problem.options })) continue;
    Object.assign(problem, fresh);
    changed = true;
  }
  let no = Math.max(0, ...draft.problems.map((p) => p.no));
  for (const { key, ...problem } of found.values()) {
    const id = slug(problem.title, draft.problems.map((p) => p.id));
    draft.problems.push({ id, rev: 0, no: ++no, ...problem, source: "check", key, status: "open" });
    changed = true;
  }
  return changed;
}

function mayReopen(plan: Plan, problem: Problem, settled: SettledRules): boolean {
  if (problem.settled?.answer === CLEARED) return true;
  const known = settled[problem.id];
  return known !== undefined && known.at === problem.settled?.at && !same(known.rules, ruleTexts(plan, problem.about));
}

/** On another computer there is no record yet, so the rules as they are now are taken as the settled ones. */
function settledRules(plan: Plan, known: SettledRules): SettledRules {
  const next: SettledRules = {};
  for (const problem of plan.problems) {
    if (problem.source !== "check" || !problem.settled || problem.settled.answer === CLEARED) continue;
    if (!problem.about.some((ref) => ref.rule)) continue;
    const old = known[problem.id];
    next[problem.id] = old?.at === problem.settled.at ? old : { at: problem.settled.at, rules: ruleTexts(plan, problem.about) };
  }
  return next;
}

function ruleTexts(plan: Plan, about: RuleRef[]): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const ref of about) {
    if (!ref.rule) continue;
    const rule = plan.systems.find((s) => s.id === ref.system)?.rules.find((r) => r.id === ref.rule);
    texts[`${ref.system}/${ref.rule}`] = rule?.text ?? "";
  }
  return texts;
}

// ---------- Small helpers ----------

const activeWires = (plan: Plan): Wire[] => plan.wires.filter((w) => w.status === "active");
const activeRules = (system: System): Rule[] => system.rules.filter((r) => r.status === "active");
const ruleRef = ({ system, rule }: RuleAt): Required<RuleRef> => ({ system: system.id, rule: rule.id });
const ruleKey = ({ system, rule }: RuleAt): string => `${system.id}/${rule.id}`;
const unique = <T>(items: T[]): T[] => [...new Set(items)];

function activeSystems(plan: Plan): Map<Id, System> {
  return new Map(plan.systems.filter((s) => s.status === "active").map((s) => [s.id, s]));
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const items = map.get(key);
  if (items) items.push(value);
  else map.set(key, [value]);
}

/** Brings "eggs", "carries" and "equipped" down to one form. It only has to be consistent, not correct. */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 4 && /[^e]ed$/.test(word)) return word.slice(0, -2).replace(/([^aeiouls])\1$/, "$1");
  if (word.length > 2 && /[^su]s$/.test(word)) return word.slice(0, -1);
  return word;
}

const stems = (text: string): string[] => (text.toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu) ?? []).map(stem);

function includesRun(words: string[], run: string[]): boolean {
  return run.length > 0 && words.some((_, i) => run.every((word, j) => words[i + j] === word));
}

function endsWith(words: string[], ending: string[]): boolean {
  return ending.length > 0 && ending.every((word, i) => words[words.length - ending.length + i] === word);
}

function list(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Deep equality for plan data. Key order and missing-versus-undefined do not count. Written here because the panel bundles this file and has no Node modules. */
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = new Map(Object.entries(a)), right = new Map(Object.entries(b));
  return [...new Set([...left.keys(), ...right.keys()])].every((key) => same(left.get(key), right.get(key)));
}

const trimEnd = (text: string): string => text.trim().replace(/[.\s]+$/, "");
const sentence = (text: string): string => (/[!?]$/.test(text.trim()) ? text.trim() : `${trimEnd(text)}.`);

function quote(text: string): string {
  const plain = trimEnd(text);
  return `"${plain.length > 160 ? `${plain.slice(0, 157).trimEnd()}...` : plain}"`;
}

const says = ({ system, rule }: RuleAt): string => `${system.name} says ${quote(rule.text)}.`;

const STATE_WORDS: Record<Status, string> = { active: "is in the plan", on_hold: "is on hold", removed: "was removed" };

/** "was removed (3 Dec 2026): it felt unfair." */
export function offWords({ status, statusNote }: Pick<System, "status" | "statusNote">): string {
  return STATE_WORDS[status] + (statusNote ? ` (${day(statusNote.at)}): ${sentence(statusNote.reason)}` : ".");
}

/** "3 Dec 2026". In UTC, so the stored text is the same on every computer. */
function day(at: Iso): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "an unknown date";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}
