// The nine tools agents get. They are handed an AgentApi and nothing wider: approving, rejecting,
// settling, removing and reopening belong to a person in the panel and must never appear here.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { slug } from "../core/changes";
import { idSchema, planChangeSchema } from "../core/schema";
import { traceDesign } from "../core/trace";
import {
  SuperWireError,
  type AgentApi, type AgentIdentity, type Change, type Id, type Plan, type Submission, type System, type Walkthrough,
} from "../shared/types";
import { addsSystem, refuseRejected, refuseRepeat, rejectedSubmissions, waitingSubmissions } from "./sent";
import { documentText, notesText, OVERVIEW_SECTIONS, overviewText, SYSTEM_SECTIONS, systemText, traceText, whatsLeftText } from "./text";

export const INSTRUCTIONS = [
  "SuperWire holds this game's plan: how each system should work, what has been made, and what not to do again.",
  "Read it before you build and report back after: get_overview, whats_left, open_system, claim, build and test, then submit_report.",
  "Changes to the design go through propose_change. Nothing you send changes the plan until a person approves it, so do not wait for that or send it twice.",
  "Never build, change or re-create anything listed as off limits.",
  "Never build a rule that contradicts another until a person settles it; it is marked DO NOT BUILD.",
].join(" ");

const text = z.string().trim().min(1);
const page = z.number().int().min(1).optional().describe("Page to read when a reply says there are more.");
const systemRef = text.describe("The system's id, such as \"pets\". Its exact name also works.");
const basedOn = z.record(idSchema, z.number().int().min(0))
  .describe("The revision you read of every existing item you touch, such as {\"pets\": 4}. open_system shows them, and read_document those of sections. For the game's own rules use \"game\", shown by get_overview.");
const about = z.strictObject({ system: idSchema, rule: idSchema.optional() });

const made = z.strictObject({
  rule: idSchema.optional().describe("Rule id in this system. Give either rule or connection."),
  connection: idSchema.optional().describe("Id of a connection to or from this system."),
  build: z.enum(["connected", "not_made"]).describe("connected: it is in the game and working together with the rest. not_made: it is missing or no longer there."),
  files: z.array(text).describe("Every file that makes it work, from the workspace folder with forward slashes. This replaces the earlier list, so also give the files already listed that still count. When open_system shows only some, read them all with its section \"rules\" or \"connections\". If one changes later, the test no longer counts."),
  testPassed: text.optional().describe("Only if you ran a test and it passed: what you ran and what it showed."),
});

const lesson = z.strictObject({
  failed: text.describe("What was tried and did not work."),
  why: text,
  instead: text.describe("What to do instead."),
  rule: idSchema.optional().describe("Give a rule id if it is only about that rule."),
  wholeGame: z.boolean().optional().describe("true if every system should know this."),
});

/** Repeats what the schema says, because some agents drop the shared definitions a schema refers to. */
const CHANGES = [
  "Applied together or not at all. New ids are short lowercase words joined by dashes. Each has a type and its fields:",
  "add_system {id, name, summary, why, when: ship|later, icon?}, edit_system {system, name?, summary?, why?, when?, icon?},",
  "add_rule {system, id, text}, edit_rule {system, rule, text}, add_idea {system, text},",
  "add_wire {id, from, to, effect: gives|costs|boosts|limits|unlocks|resets|turns_into|needs, label, detail?}, edit_wire {wire, effect?, label?, detail?},",
  "add_lesson {id, appliesTo: \"game\" or {system, rule?}, failed, why, instead}, add_game_rule {text},",
  "add_problem {id, kind: contradicts|look_into, title, detail, about: [{system, rule?}]}, add_walkthrough {id, name, steps: [{system, what}]},",
  "add_section {id, title, text, system?, below?, after?}, edit_section {section, title?, text?, below?} for the person's game document, in plain Markdown. Read it with read_document first. A system's rules are shown in its section by themselves, so do not write them again.",
  "A wire is a connection between two systems.",
].join(" ");

const readOnly = { readOnlyHint: true, openWorldHint: false };
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export function registerTools(server: McpServer, api: AgentApi): void {
  const who = (session: string | undefined): AgentIdentity => ({ name: agentName(server), session: session ?? "" });

  server.registerTool("get_overview", {
    title: "Get overview",
    description: "Call this first in every session, before planning or writing code. It gives the game's idea, the rules for every system, the system ids, open problems, what is off limits, and new ideas that wait for a person or were rejected.",
    inputSchema: z.strictObject({ section: z.enum(OVERVIEW_SECTIONS).optional().describe("Read one part in full."), page }),
    annotations: readOnly,
  }, ({ section, page }) => reply(async () => {
    return overviewText(await api.plan(), { claims: await api.claims(), now: new Date(), section, page });
  }));

  server.registerTool("open_system", {
    title: "Open a system",
    description: "Call this before you plan, change or build anything in a system, and again if a revision is refused. It gives the rules and their build state, lessons from past mistakes, what is waiting for a person, the last rejection, connected systems, what is off limits, and the revisions to pass as basedOn.",
    inputSchema: z.strictObject({ system: systemRef, section: z.enum(SYSTEM_SECTIONS).optional().describe("Read one part in full."), page }),
    annotations: readOnly,
  }, ({ system, section, page }, { sessionId }) => reply(async () => {
    const plan = await api.plan();
    return systemText(plan, findSystem(plan, system).id, { claims: await api.claims(), session: who(sessionId).session, now: new Date(), section, page });
  }));

  server.registerTool("read_document", {
    title: "Read the game document",
    description: "Call this when you need the fuller picture behind the rules, such as the mood, the story or what the person has in mind, and before you suggest changes to the document. Without a section it lists them. open_system already shows the start of what is written about its system.",
    inputSchema: z.strictObject({ section: text.optional().describe("Id of a section, or of the system it is about."), page }),
    annotations: readOnly,
  }, ({ section, page }) => reply(async () => documentText(await api.plan(), { section, page })));

  server.registerTool("whats_left", {
    title: "See what is left",
    description: "Call this when you need to choose what to work on, or when asked what is still missing. It lists what is not made or not tested, with what the game needs to ship first, and leaves out anything off limits. Do not build a rule it marks DO NOT BUILD: a person has to settle its contradiction first.",
    inputSchema: z.strictObject({ page }),
    annotations: readOnly,
  }, ({ page }, { sessionId }) => reply(async () => {
    return whatsLeftText(await api.plan(), { claims: await api.claims(), session: who(sessionId).session, now: new Date(), page });
  }));

  server.registerTool("claim", {
    title: "Claim a system",
    description: "Call this before you build in a system, so no other agent works on it at the same time; submit_report needs it. A claim lasts 30 minutes: renew it during longer work and release it if you stop without reporting.",
    inputSchema: z.strictObject({ system: systemRef, action: z.enum(["take", "renew", "release"]).default("take") }),
    annotations: { ...writes, idempotentHint: true },
  }, ({ system, action }, { sessionId }) => reply(async () => {
    const { id } = findSystem(await api.plan(), system);
    const claim = await api.claim(who(sessionId), id, action);
    if (!claim) return `You no longer hold ${id}.`;
    const minutes = Math.max(0, Math.round((Date.parse(claim.until) - Date.now()) / 60_000));
    return `${id} is yours for ${minutes} minutes. Follow its rules in open_system, then send what you made with submit_report.`;
  }));

  server.registerTool("propose_change", {
    title: "Propose a change",
    description: "Call this when the design itself should change: a new system, rule, connection, idea, walkthrough or lesson, different wording, writing for the game document, or a problem you found. Call it before building anything the plan does not cover. A person decides; to say what you built, use submit_report instead.",
    inputSchema: z.strictObject({
      title: text.describe("What changes and why, in a few plain words a player would understand."),
      basedOn,
      changes: z.array(planChangeSchema).min(1).describe(CHANGES),
    }),
    annotations: writes,
  }, (input, { sessionId }) => reply(async () => {
    const plan = await api.plan();
    refuseRepeat(plan, input.changes);
    refuseRejected(plan, input.changes);
    return sentText(await api.propose(who(sessionId), input));
  }));

  server.registerTool("submit_report", {
    title: "Submit a report",
    description: "Call this as soon as you finish or stop building in a system you claimed, even if part of it is unfinished. Say what is made, what you tested, what went wrong, and what the next session needs to know.",
    inputSchema: z.strictObject({
      system: systemRef,
      title: text.describe("What you did, in a few plain words."),
      basedOn,
      made: z.array(made).default([]).describe("One entry per rule or connection you worked on."),
      handoff: text.optional().describe("Where you stopped, what is unfinished and what to do next, for a session that knows nothing about yours."),
      lessons: z.array(lesson).default([]).describe("Approaches that failed, so nobody tries them again."),
      lookAt: z.array(text).default([]).describe("Things a person should check in the game, such as \"the merge screen\"."),
    }),
    annotations: writes,
  }, ({ system: ref, title, basedOn, lookAt, ...work }, { sessionId }) => reply(async () => {
    const plan = await api.plan();
    const system = findSystem(plan, ref);
    const changes = reportChanges(plan, system, work, new Date().toISOString());
    refuseRepeat(plan, changes);
    return sentText(await api.report(who(sessionId), system.id, { title, basedOn, changes, lookAt }));
  }));

  server.registerTool("trace_design", {
    title: "Trace the design",
    description: "Call this before building something that spans several systems, or to check an idea. It follows what a player does step by step and shows where systems do not connect or their rules clash. It changes nothing.",
    inputSchema: z.strictObject({
      walkthrough: idSchema.optional().describe("Id of a saved walkthrough, listed by get_overview. Leave it out to trace your own steps."),
      name: text.optional().describe("What the player is doing, such as \"Hatch and merge a pet\"."),
      steps: z.array(z.strictObject({ system: idSchema, what: text.describe("What the player does or gets here.") })).min(1).optional()
        .describe("The steps in order, each in one system. A system that is not in the plan yet is fine."),
      page,
    }),
    annotations: readOnly,
  }, ({ walkthrough, name, steps, page }) => reply(async () => {
    const plan = await api.plan();
    const walk = steps ? { name: name ?? "Your steps", steps } : savedWalkthrough(plan, walkthrough);
    return traceText(plan, walk, traceDesign(plan, walk), page);
  }));

  server.registerTool("sort_notes", {
    title: "Sort old notes",
    description: "Call this only when the person asks you to sort the old notes found in their project. Without suggestions it lists unsorted notes; with them it saves your suggested marks for a person to decide and lists the next ones.",
    inputSchema: z.strictObject({
      suggestions: z.array(z.strictObject({
        id: idSchema,
        mark: z.enum(["valid", "contradicts", "look_into", "done", "outdated"])
          .describe("valid: still true and belongs in the plan. contradicts: clashes with the plan. look_into: unclear. done: already made. outdated: no longer wanted."),
        reason: text.describe("One short sentence."),
        about: about.optional().describe("The system or rule the note is about."),
      })).default([]),
      page,
    }),
    annotations: writes,
  }, ({ suggestions, page }, { sessionId }) => reply(async () => {
    if (suggestions.length === 0) return notesText(await api.plan(), page);
    await api.suggestNotes(who(sessionId), suggestions);
    return `Saved ${suggestions.length}.\n${notesText(await api.plan())}`;
  }));
}

/** Words SuperWire uses for its own sources, so an agent cannot pass for a person. */
const RESERVED = new Set(["human", "check", "person", "you", "superwire"]);

export function agentName(server: McpServer): string {
  const name = server.server.getClientVersion()?.name.replace(/\s+/g, " ").trim().slice(0, 60) ?? "";
  return name === "" || RESERVED.has(name.toLowerCase()) ? "agent" : name;
}

async function reply(work: () => Promise<string>): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: await work() }] };
  } catch (error) {
    const message = error instanceof SuperWireError
      ? error.message
      : `SuperWire could not do this: ${error instanceof Error ? error.message : String(error)}. Try once more, then tell the person.`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

function sentText(sent: Submission): string {
  const changes = `${sent.changes.length} ${sent.changes.length === 1 ? "change" : "changes"}`;
  return `Sent "${sent.title}" (${sent.id}) with ${changes}. It waits for a person to approve it, and the plan stays as it is until then. Do not send it again; carry on with other work.`;
}

function findSystem(plan: Plan, ref: string): System {
  const wanted = ref.toLowerCase();
  const found = plan.systems.find((s) => s.id === ref) ?? plan.systems.find((s) => s.name.toLowerCase() === wanted);
  if (found) return found;
  const name = `"${ref.slice(0, 80)}"`;
  const waiting = waitingSubmissions(plan).find((s) => addsSystem(s, ref));
  if (waiting) {
    throw new SuperWireError("not_found", `${name} is not in the plan yet. ${waiting.by} suggested it on ${waiting.at.slice(0, 10)} and it waits for a person. Do not suggest it again or build it yet. Read it with get_overview {"section":"waiting"}, or pick other work with whats_left.`);
  }
  const refused = rejectedSubmissions(plan).find((s) => addsSystem(s, ref));
  if (refused) {
    throw new SuperWireError("not_found", `${name} is not in the plan. A person rejected it on ${refused.decided?.at.slice(0, 10)}: ${refused.decided?.reason ?? "no reason given"}`);
  }
  const words = wanted.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2);
  const close = plan.systems.filter((s) => words.some((word) => `${s.id} ${s.name}`.toLowerCase().includes(word))).slice(0, 5);
  const hint = close.length ? `Did you mean ${close.map((s) => s.id).join(", ")}?` : "Use get_overview to see the system ids, or suggest a new system with propose_change.";
  throw new SuperWireError("not_found", `There is no system ${name}. ${hint}`);
}

function savedWalkthrough(plan: Plan, id: Id | undefined): Walkthrough {
  const saved = plan.walkthroughs.find((w) => w.id === id);
  if (saved) return saved;
  const known = plan.walkthroughs.slice(0, 10).map((w) => w.id).join(", ");
  const more = plan.walkthroughs.length > 10 ? `. ${plan.walkthroughs.length - 10} more are listed by get_overview {"section":"walkthroughs"}` : "";
  throw new SuperWireError("invalid", `${id ? `There is no walkthrough "${id}". ` : ""}Give the steps to trace${known ? `, or one of these walkthroughs: ${known}${more}` : ""}.`);
}

interface Work { made: z.infer<typeof made>[]; handoff?: string; lessons: z.infer<typeof lesson>[] }

function reportChanges(plan: Plan, system: System, work: Work, at: string): Change[] {
  const changes: Change[] = work.made.map((item) => {
    if (item.build === "not_made" && item.testPassed) throw new SuperWireError("invalid", "Something that is not made cannot have a passed test. Use \"connected\", or leave out testPassed.");
    return {
      type: "report_build",
      target: target(plan, system, item),
      build: item.build,
      files: item.files,
      ...(item.testPassed ? { testPassed: { at, note: item.testPassed } } : {}),
    };
  });
  if (work.handoff) changes.push({ type: "set_handoff", system: system.id, text: work.handoff });

  // Lessons still waiting for approval already hold their ids.
  const taken = new Set(plan.lessons.map((l) => l.id));
  for (const s of plan.submissions) for (const c of s.changes) if (c.type === "add_lesson") taken.add(c.id);
  for (const { rule, wholeGame, ...what } of work.lessons) {
    const id = slug(what.failed, taken);
    taken.add(id);
    changes.push({ type: "add_lesson", id, appliesTo: wholeGame ? "game" : { system: system.id, ...(rule ? { rule } : {}) }, ...what });
  }
  if (changes.length === 0) throw new SuperWireError("invalid", "The report is empty. Fill in made, handoff or lessons.");
  return changes;
}

function target(plan: Plan, system: System, item: z.infer<typeof made>): { system: Id; rule: Id } | { wire: Id } {
  if (item.rule && !item.connection) return { system: system.id, rule: item.rule };
  if (!item.connection || item.rule) throw new SuperWireError("invalid", "Each entry in made needs either a rule or a connection, not both.");
  const wire = plan.wires.find((w) => w.id === item.connection);
  if (!wire || (wire.from !== system.id && wire.to !== system.id)) {
    throw new SuperWireError("not_found", `"${item.connection}" is not a connection of ${system.id}. open_system lists them under Connections.`);
  }
  return { wire: wire.id };
}
