import { z } from "zod";
import type {
  Build, Change, Claim, Effect, FileStamp, Game, Layout, Lesson, Note, NoteMark, Plan, Problem, Proof, Rule, RuleRef,
  Status, Submission, System, Walkthrough, Wire,
} from "../shared/types";
import { systemIcons } from "../shared/systemIcons";
import { DEVICE_NAME } from "./changes";

/** Ids become file names, so every id is checked with this before a path is built from it. */
export const idSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Use 1 to 64 lowercase letters, digits and dashes, starting with a letter or digit")
  .refine((id) => !DEVICE_NAME.test(id), "Windows does not allow this name for a file, so pick another id");

export const isoSchema = z.iso.datetime({ offset: true, error: "Use an ISO 8601 date and time, such as 2026-01-31T12:00:00Z" });
const revSchema = z.int().nonnegative();

export const statusSchema = z.enum(["active", "on_hold", "removed"]);
export const buildSchema = z.enum(["not_made", "connected", "proven"]);
export const effectSchema = z.enum(["gives", "costs", "boosts", "limits", "unlocks", "resets", "turns_into", "needs"]);
export const noteMarkSchema = z.enum(["valid", "contradicts", "look_into", "done", "outdated"]);
const whenSchema = z.enum(["ship", "later"]);
const problemKindSchema = z.enum(["contradicts", "look_into"]);

export const proofSchema = z.strictObject({
  kind: z.enum(["test", "studio", "human"]),
  by: z.string(),
  at: isoSchema,
  note: z.string().optional(),
});

const statusNoteSchema = z.strictObject({ at: isoSchema, reason: z.string() });

const trackable = {
  status: statusSchema,
  statusNote: statusNoteSchema.optional(),
  build: buildSchema,
  proof: proofSchema.optional(),
  stale: z.strictObject({ at: isoSchema, file: z.string() }).optional(),
  files: z.array(z.string()),
  reported: z.strictObject({ by: z.string(), at: isoSchema }).optional(),
};

const saysWhy = (item: { status: Status; statusNote?: unknown }) => item.status === "active" || item.statusNote !== undefined;
const missingReason = { path: ["statusNote"], error: "Anything on hold or removed needs a date and a reason" };

export const ruleSchema = z
  .strictObject({ id: idSchema, text: z.string(), valid: z.strictObject({ at: isoSchema }).optional(), ...trackable })
  .refine(saysWhy, missingReason);

export const systemSchema = z
  .strictObject({
    id: idSchema,
    rev: revSchema,
    name: z.string(),
    icon: z.string().optional(),
    when: whenSchema,
    status: statusSchema,
    statusNote: statusNoteSchema.optional(),
    summary: z.string(),
    why: z.string(),
    rules: z.array(ruleSchema),
    ideas: z.array(z.string()),
    handoff: z.strictObject({ by: z.string(), at: isoSchema, text: z.string() }).optional(),
  })
  .refine(saysWhy, missingReason);

export const wireSchema = z
  .strictObject({
    id: idSchema,
    rev: revSchema,
    from: idSchema,
    to: idSchema,
    effect: effectSchema,
    label: z.string(),
    detail: z.string().optional(),
    ...trackable,
  })
  .refine(saysWhy, missingReason);

export const ruleRefSchema = z.strictObject({ system: idSchema, rule: idSchema.optional() });
const appliesToSchema = z.union([z.literal("game"), ruleRefSchema]);

export const lessonSchema = z.strictObject({
  id: idSchema,
  rev: revSchema,
  appliesTo: appliesToSchema,
  failed: z.string(),
  why: z.string(),
  instead: z.string(),
  by: z.string(),
  at: isoSchema,
});

export const stepsSchema = z.array(z.strictObject({ system: idSchema, what: z.string() }));

// A problem's options hold changes and add_problem holds options, so one side has to be looked up lazily.
// An answer can only change the plan: what was made is reported, never settled.
const optionsSchema = z.array(
  z.strictObject({
    label: z.string(),
    result: z.string(),
    get changes(): z.ZodType<Change[], Change[]> {
      return z.array(planChangeSchema);
    },
  }),
);

const planChanges = [
  z.strictObject({
    type: z.literal("add_system"), id: idSchema, name: z.string(), summary: z.string(), why: z.string(), when: whenSchema,
    icon: z.string().optional().describe(`Picture on the map, one of: ${systemIcons.join(", ")}`),
  }),
  z.strictObject({
    type: z.literal("edit_system"), system: idSchema, name: z.string().optional(), summary: z.string().optional(),
    why: z.string().optional(), when: whenSchema.optional(),
    icon: z.string().optional().describe("Picture on the map, with a name from the list at add_system"),
  }),
  z.strictObject({ type: z.literal("add_rule"), system: idSchema, id: idSchema, text: z.string() }),
  z.strictObject({ type: z.literal("edit_rule"), system: idSchema, rule: idSchema, text: z.string() }),
  z.strictObject({ type: z.literal("add_idea"), system: idSchema, text: z.string() }),
  z.strictObject({
    type: z.literal("add_wire"), id: idSchema, from: idSchema, to: idSchema, effect: effectSchema, label: z.string(),
    detail: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal("edit_wire"), wire: idSchema, effect: effectSchema.optional(), label: z.string().optional(),
    detail: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal("add_lesson"), id: idSchema, appliesTo: appliesToSchema, failed: z.string(), why: z.string(), instead: z.string(),
  }),
  z.strictObject({ type: z.literal("add_game_rule"), text: z.string() }),
  z.strictObject({
    type: z.literal("add_problem"), id: idSchema, kind: problemKindSchema, title: z.string(), detail: z.string(),
    about: z.array(ruleRefSchema), options: optionsSchema.optional(),
  }),
  z.strictObject({ type: z.literal("add_walkthrough"), id: idSchema, name: z.string(), steps: stepsSchema }),
  z.strictObject({ type: z.literal("set_handoff"), system: idSchema, text: z.string() }),
  z.strictObject({
    type: z.literal("add_section"), id: idSchema, title: z.string(), text: z.string().describe("Markdown without its rules, which are shown by themselves"),
    system: idSchema.optional(), below: z.string().optional().describe("Writing under the rules"), after: idSchema.optional().describe("Section it goes under. The end when left out"),
  }),
  z.strictObject({
    type: z.literal("edit_section"), section: idSchema, title: z.string().optional(),
    text: z.string().optional().describe("The whole new text, not only what changes"), below: z.string().optional(),
  }),
] as const;

const reportChange = z.strictObject({
  type: z.literal("report_build"),
  target: z.union([z.strictObject({ system: idSchema, rule: idSchema }), z.strictObject({ wire: idSchema })]),
  build: z.enum(["not_made", "connected"]),
  files: z.array(z.string()),
  testPassed: z.strictObject({ at: isoSchema, note: z.string().optional() }).optional(),
});

/** Every change to the design. What was made goes through a report instead. */
export const planChangeSchema: z.ZodType<Change, Change> = z.discriminatedUnion("type", planChanges);
export const changeSchema: z.ZodType<Change, Change> = z.discriminatedUnion("type", [...planChanges, reportChange]);

export const problemSchema = z.strictObject({
  id: idSchema,
  rev: revSchema,
  no: z.int().positive(),
  kind: problemKindSchema,
  title: z.string(),
  detail: z.string(),
  about: z.array(ruleRefSchema),
  options: optionsSchema,
  source: z.string(),
  key: z.string().optional(),
  status: z.enum(["open", "settled"]),
  settled: z.strictObject({ at: isoSchema, answer: z.string() }).optional(),
});

export const walkthroughSchema = z.strictObject({ id: idSchema, rev: revSchema, name: z.string(), steps: stepsSchema });

export const sectionSchema = z.strictObject({
  id: idSchema, rev: revSchema, title: z.string(), order: z.number(), system: idSchema.optional(), text: z.string(), below: z.string().optional(),
  edited: z.strictObject({ by: z.string(), at: isoSchema }),
});

export const gameSchema = z.strictObject({
  rev: revSchema, name: z.string(), pitch: z.string(), rules: z.array(z.string()),
  removedRules: z.array(z.strictObject({ text: z.string(), at: isoSchema, reason: z.string() })).optional(),
});

export const layoutSchema = z.record(idSchema, z.strictObject({ x: z.number(), y: z.number() }));

export const submissionSchema = z.strictObject({
  id: idSchema,
  kind: z.enum(["report", "change"]),
  by: z.string(),
  at: isoSchema,
  title: z.string(),
  basedOn: z.record(idSchema, revSchema),
  changes: z.array(changeSchema),
  replaces: z.record(z.string(), z.string()),
  lookAt: z.array(z.string()),
  status: z.enum(["waiting", "approved", "rejected"]),
  decided: z.strictObject({ at: isoSchema, reason: z.string().optional() }).optional(),
});

export const noteSchema = z.strictObject({
  id: idSchema,
  text: z.string(),
  source: z.string(),
  line: z.int().optional(),
  suggested: z
    .strictObject({ mark: noteMarkSchema, reason: z.string(), about: ruleRefSchema.optional(), by: z.string() })
    .optional(),
  mark: noteMarkSchema.optional(),
});

export const planSchema = z.strictObject({
  game: gameSchema,
  systems: z.array(systemSchema),
  wires: z.array(wireSchema),
  lessons: z.array(lessonSchema),
  problems: z.array(problemSchema),
  walkthroughs: z.array(walkthroughSchema),
  sections: z.array(sectionSchema),
  submissions: z.array(submissionSchema),
  notes: z.array(noteSchema),
  layout: layoutSchema,
});

export const claimSchema = z.strictObject({ system: idSchema, agent: z.string(), session: z.string(), until: isoSchema });
export const fileStampSchema = z.strictObject({ mtimeMs: z.number(), size: z.number() });
