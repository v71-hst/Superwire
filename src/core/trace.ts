// Follows one player's path through the plan and says what they run into on the way.
import { missingStep, offWords, wiresBetween } from "./checks";
import type { FoundProblem, Id, Plan, Problem, TraceDesign, TraceStep } from "../shared/types";

/** Works on paths that are not in the plan yet, so step systems may not exist. found leaves out what the plan already has a number for. */
export const traceDesign: TraceDesign = (plan, walk) => {
  const known = new Set(plan.problems.map((problem) => problem.key));
  const found = new Map<string, FoundProblem>();
  const places = placeProblems(plan, walk.steps.map((step) => step.system));

  const steps = walk.steps.map(({ system, what }, i): TraceStep => {
    const next = walk.steps[i + 1]?.system;
    const between = next === undefined || next === system ? [] : wiresBetween(plan, system, next);
    const wire = between.find((w) => w.status === "active");
    const notes = systemNotes(plan, system);
    if (!wire) notes.push(...between.map((off) => `The connection "${off.label}" to the next step ${offWords(off)}`));
    const gap = missingStep(plan, walk, i);
    if (gap && !known.has(gap.key)) found.set(gap.key, gap);
    return { system, what, ...(wire ? { wire: wire.id } : {}), problems: places[i] ?? [], notes };
  });
  return { steps, found: [...found.values()] };
};

/**
 * Problem numbers for each step. A problem between two systems belongs to the step that goes from one
 * to the other. Any other is shown once, at the first step it touches.
 */
function placeProblems(plan: Plan, path: Id[]): number[][] {
  const places = path.map((): number[] => []);
  const open = plan.problems.filter((p) => p.status === "open").sort((a, b) => a.no - b.no);
  for (const problem of open) {
    const crossings = path.flatMap((system, i) => {
      const next = path[i + 1];
      return next !== undefined && next !== system && isAbout(problem, system) && isAbout(problem, next) ? [i] : [];
    });
    const first = path.findIndex((system) => isAbout(problem, system));
    for (const i of crossings.length > 0 ? crossings : [first]) places[i]?.push(problem.no);
  }
  return places;
}

const isAbout = (problem: Problem, system: Id): boolean => problem.about.some((ref) => ref.system === system);

function systemNotes(plan: Plan, id: Id): string[] {
  const system = plan.systems.find((s) => s.id === id);
  if (!system) return [`There is no system called "${id}" in the plan.`];
  if (system.status !== "active") return [`${system.name} ${offWords(system)}`];
  return system.when === "later" ? [`${system.name} is planned for later, not the first release.`] : [];
}
