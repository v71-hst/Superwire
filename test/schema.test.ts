import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as schema from "../src/core/schema";
import type {
  Build, Change, Claim, DocSection, Effect, FileStamp, Game, Layout, Lesson, Note, NoteMark, Plan, Problem, Proof, Rule, RuleRef,
  Status, Submission, System, Walkthrough, Wire,
} from "../src/shared/types";

// ---------- Compile-time proof that each schema accepts and returns exactly its type (checked by `npx tsc --noEmit`) ----------

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
/** Writes nested types out in full, so an interface and an inferred object with the same keys compare as the same. */
type Flat<T> = T extends object ? { [K in keyof T]: Flat<T[K]> } : T;
type Exact<S extends z.ZodType, T> = Same<Flat<z.output<S>>, Flat<T>> extends true ? Same<Flat<z.input<S>>, Flat<T>> : false;
type AllTrue<T extends true[]> = T;

export type SchemasMatchTypes = AllTrue<[
  Exact<typeof schema.gameSchema, Game>,
  Exact<typeof schema.systemSchema, System>,
  Exact<typeof schema.ruleSchema, Rule>,
  Exact<typeof schema.wireSchema, Wire>,
  Exact<typeof schema.lessonSchema, Lesson>,
  Exact<typeof schema.problemSchema, Problem>,
  Exact<typeof schema.walkthroughSchema, Walkthrough>,
  Exact<typeof schema.submissionSchema, Submission>,
  Exact<typeof schema.noteSchema, Note>,
  Exact<typeof schema.sectionSchema, DocSection>,
  Exact<typeof schema.layoutSchema, Layout>,
  Exact<typeof schema.planSchema, Plan>,
  Exact<typeof schema.changeSchema, Change>,
  Exact<typeof schema.claimSchema, Claim>,
  Exact<typeof schema.fileStampSchema, FileStamp>,
  Exact<typeof schema.proofSchema, Proof>,
  Exact<typeof schema.ruleRefSchema, RuleRef>,
  Exact<typeof schema.statusSchema, Status>,
  Exact<typeof schema.buildSchema, Build>,
  Exact<typeof schema.effectSchema, Effect>,
  Exact<typeof schema.noteMarkSchema, NoteMark>,
]>;
// The check itself must notice a missing optional key and a widened value.
export type CheckNotices = AllTrue<[
  Same<Same<Flat<{ a: 1 }>, Flat<{ a: 1; b?: 2 }>>, false>,
  Same<Same<Flat<{ a: "x" }>, Flat<{ a: string }>>, false>,
]>;
// changeSchema carries an explicit type because it is recursive, which would hide a missing kind of change or a missing
// field. So the kinds and fields it really has are compared too.
type Keys<C> = C extends { type: infer T extends string } ? { [K in T]: Exclude<keyof C, "type"> } : never;
type Merge<U> = { [K in U extends unknown ? keyof U : never]: U extends Record<K, infer V> ? V : never };
const changeKeys: { [T in Change["type"]]: Record<Merge<Keys<Change>>[T] & string, true> } = {
  add_system: { id: true, name: true, summary: true, why: true, when: true, icon: true },
  edit_system: { system: true, name: true, summary: true, why: true, when: true, icon: true },
  add_rule: { system: true, id: true, text: true },
  edit_rule: { system: true, rule: true, text: true },
  add_idea: { system: true, text: true },
  add_wire: { id: true, from: true, to: true, effect: true, label: true, detail: true },
  edit_wire: { wire: true, effect: true, label: true, detail: true },
  add_lesson: { id: true, appliesTo: true, failed: true, why: true, instead: true },
  add_game_rule: { text: true },
  add_problem: { id: true, kind: true, title: true, detail: true, about: true, options: true },
  add_walkthrough: { id: true, name: true, steps: true },
  report_build: { target: true, build: true, files: true, testPassed: true },
  set_handoff: { system: true, text: true },
  add_section: { id: true, title: true, text: true, system: true, below: true, after: true },
  edit_section: { section: true, title: true, text: true, below: true },
};

const at = "2026-01-02T03:04:05.000Z";
const rule = { id: "equip-3", text: "Equip 3 pets", status: "active", build: "not_made", files: [] };
const system = { id: "pets", rev: 1, name: "Pets", when: "ship", status: "active", summary: "", why: "", rules: [rule], ideas: [] };

describe("idSchema", () => {
  it.each(["pets", "3-pets", "a", "a".repeat(64), "console", "com10"])("accepts %s", (id) => {
    expect(schema.idSchema.safeParse(id).success).toBe(true);
  });

  it.each([
    "", "../pets", "a/b", "a\\b", "Pets", "-pets", "pets.json", "pets\n", "pets ", "a".repeat(65), "c:", "é", "con", "nul", "com1",
  ])("refuses %j", (id) => {
    expect(schema.idSchema.safeParse(id).success).toBe(false);
  });
});

describe("changeSchema", () => {
  it("knows exactly the kinds and fields in the contract", () => {
    type Shape = { properties: Record<string, { const?: string }> };
    const fieldsOf = (changes: z.ZodType) => {
      const json = z.toJSONSchema(changes) as unknown as { oneOf: (Shape | { $ref: string })[]; $defs?: Record<string, Shape> };
      const shapes = json.oneOf.map((shape) => ("$ref" in shape ? json.$defs![shape.$ref.split("/").at(-1)!]! : shape));
      return Object.fromEntries(shapes.map(({ properties: { type, ...fields } }) => [type?.const, Object.keys(fields).sort()]));
    };
    const wanted = Object.fromEntries(Object.entries(changeKeys).map(([type, fields]) => [type, Object.keys(fields).sort()]));
    expect(fieldsOf(schema.changeSchema)).toEqual(wanted);
    // Proposals and answers can change the plan, but only a report says what was made.
    const { report_build: _, ...plan } = wanted;
    expect(fieldsOf(schema.planChangeSchema)).toEqual(plan);
  });

  it("checks changes nested inside a problem's options", () => {
    const problem = (changes: unknown[]) => ({
      type: "add_problem", id: "p", kind: "look_into", title: "", detail: "", about: [], options: [{ label: "", result: "", changes }],
    });
    expect(schema.changeSchema.safeParse(problem([{ type: "add_game_rule", text: "x" }])).success).toBe(true);
    expect(schema.changeSchema.safeParse(problem([{ type: "add_rule", system: "../x", id: "r", text: "x" }])).success).toBe(false);
  });

  it("gives an agent no way to set human decisions", () => {
    const report = { type: "report_build", target: { wire: "w" }, build: "connected", files: [] };
    expect(schema.changeSchema.safeParse(report).success).toBe(true);
    expect(schema.changeSchema.safeParse({ ...report, build: "proven" }).success).toBe(false);
    expect(schema.changeSchema.safeParse({ ...report, proof: { kind: "human", by: "me", at } }).success).toBe(false);
    expect(schema.changeSchema.safeParse({ type: "edit_system", system: "pets", status: "removed" }).success).toBe(false);
  });
});

describe("stored items", () => {
  it("need a reason when on hold or removed", () => {
    expect(schema.systemSchema.safeParse(system).success).toBe(true);
    expect(schema.systemSchema.safeParse({ ...system, status: "on_hold" }).success).toBe(false);
    expect(schema.systemSchema.safeParse({ ...system, rules: [{ ...rule, status: "removed" }] }).success).toBe(false);
    expect(schema.systemSchema.safeParse({ ...system, status: "on_hold", statusNote: { at, reason: "Later" } }).success).toBe(true);
  });

  it("refuse unknown keys instead of dropping them", () => {
    expect(schema.systemSchema.safeParse({ ...system, sumary: "typo" }).success).toBe(false);
  });

  it("refuse unsafe ids used as keys", () => {
    expect(schema.layoutSchema.safeParse({ pets: { x: 1, y: 2 } }).success).toBe(true);
    expect(schema.layoutSchema.safeParse({ "../x": { x: 1, y: 2 } }).success).toBe(false);
  });
});
