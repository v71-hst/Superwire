import { afterEach, describe, expect, it } from "vitest";
import type { HumanAction, PanelState, Route } from "../src/shared/protocol";
import type { Change, Plan } from "../src/shared/types";
import { describeChange, offLimitsRef, systemsOf } from "../src/webview/screens/changeText";
import { tidebreak } from "./fixtures/tidebreak";
import { openPanel } from "./harness/panel.mjs";

type Panel = Awaited<ReturnType<typeof openPanel>>;
let panel: Panel | undefined;
afterEach(async () => {
  await panel?.close();
  panel = undefined;
});

async function open(route?: Route, options: { fixture?: string; width?: number; edit?: (state: PanelState) => void } = {}): Promise<Panel> {
  const { edit, ...rest } = options;
  panel = await openPanel({ ...(route ? { route } : {}), ...rest, reducedMotion: true });
  if (edit) {
    // The function is sent as text, because the page's own rules for scripts do not allow eval.
    await panel.page.evaluate(`window.changeState(${edit.toString()})`);
    await panel.settle();
  }
  return panel;
}
const sent = (p: Panel): Promise<HumanAction[]> => p.page.evaluate(() => window.sentActions);
const button = (p: Panel, name: string | RegExp) => p.page.getByRole("button", { name });

describe("changes in words", () => {
  const plan = (): Plan => tidebreak().plan!;
  const words = (change: Change): string => {
    const { what, text, was, notes } = describeChange(plan(), change);
    return [what, text, was, ...notes].join("\n");
  };

  it("leaves nothing out that would be saved", () => {
    const changes: [Change, string[]][] = [
      [{ type: "add_system", id: "boats", name: "Boats", summary: "They float", why: "Islands are far", when: "later" }, ["Boats", "They float", "Islands are far", "Later"]],
      [{ type: "edit_system", system: "pets", name: "Friends", why: "" }, ["Friends", "Why it's in the game: Nothing", "Pets"]],
      [{ type: "add_wire", id: "w", from: "pets", to: "shop", effect: "limits", label: "crowd", detail: "Too many pets" }, ["Pets crowd Shop", "Limits", "Too many pets"]],
      [{ type: "edit_wire", wire: "eggs-pets", effect: "needs", detail: "New detail" }, ["Needs", "Turns into", "New detail", "Every egg gives one pet."]],
      [{ type: "add_lesson", id: "l", appliesTo: "game", failed: "It broke", why: "HIDDEN WHY", instead: "Do this" }, ["the whole game", "It broke", "HIDDEN WHY", "Do this"]],
      [{ type: "add_lesson", id: "l", appliesTo: { system: "pets", rule: "gold" }, failed: "a", why: "b", instead: "c" }, ["Pets", "Three of the same pet make a gold one"]],
      [{ type: "add_problem", id: "p", kind: "look_into", title: "Why?", detail: "The long story", about: [{ system: "shop" }] }, ["Why?", "The long story", "Shop"]],
      [{ type: "add_walkthrough", id: "x", name: "First pet", steps: [{ system: "eggs", what: "It hatches" }, { system: "pets", what: "It follows" }] }, ["First pet", "1. Eggs: It hatches", "2. Pets: It follows"]],
    ];
    for (const [change, parts] of changes) for (const part of parts) expect(words(change)).toContain(part);
  });

  it("finds what is off limits, also through its system", () => {
    expect(offLimitsRef(plan(), { type: "edit_rule", system: "pets", rule: "fight", text: "x" })).toEqual({ kind: "rule", system: "pets", rule: "fight" });
    expect(offLimitsRef(plan(), { type: "add_rule", system: "auto-clicker", id: "x", text: "x" })).toEqual({ kind: "system", system: "auto-clicker" });
    expect(offLimitsRef(plan(), { type: "edit_rule", system: "pets", rule: "gold", text: "x" })).toBeUndefined();
  });

  it("counts the systems of a walkthrough", () => {
    expect(systemsOf(plan(), [{ type: "add_walkthrough", id: "x", name: "n", steps: [{ system: "eggs", what: "a" }, { system: "pets", what: "b" }] }])).toEqual(["eggs", "pets"]);
  });
});

describe("approving", () => {
  const goldPets: Route = { at: "submission", submission: "gold-pets" };
  const approve = async (p: Panel): Promise<void> => {
    await button(p, "I checked it: the merge screen").click();
    await button(p, "Approve 3 changes").click();
    await expect.poll(async () => (await sent(p)).some((a) => a.do === "approve")).toBe(true);
    await p.settle();
  };

  it("saves what the person checked in Studio", async () => {
    const p = await open(goldPets);
    await approve(p);
    expect(await sent(p)).toMatchObject([{ do: "approve" }, { do: "confirm", kind: "studio", item: { kind: "rule", system: "pets", rule: "gold" } }]);
  }, 60_000);

  it("does not vouch for code that changed after it was tested", async () => {
    const p = await open(goldPets, { edit: (state) => {
      // Stands in for linkedFiles.check(), which drops the proof while the approval is saved.
      const rule = state.plan!.systems.find((s) => s.id === "pets")!.rules.find((r) => r.id === "gold")!;
      Object.defineProperty(rule, "build", { get: () => "connected", set: () => undefined, enumerable: true });
    } });
    await approve(p);
    expect((await sent(p)).map((a) => a.do)).toEqual(["approve"]);
    await p.page.getByRole("alert").getByText("changed after it was tested, so your check was not saved").waitFor();
  }, 60_000);

  it("does not promise a check for work nobody tested", async () => {
    const p = await open(goldPets, { edit: (state) => {
      const [report] = state.plan!.submissions.find((s) => s.id === "gold-pets")!.changes;
      if (report?.type === "report_build") delete report.testPassed;
    } });
    await button(p, "I checked it: the merge screen").click();
    await p.page.getByText(/not tested, so SuperWire can't tell .* on the page of Pets\./).waitFor();
    await button(p, "Approve 3 changes").click();
    await p.settle();
    expect((await sent(p)).map((a) => a.do)).toEqual(["approve"]);
  }, 60_000);

  it("shows everything the answers of a new problem would change", async () => {
    const p = await open({ at: "submission", submission: "faster-coins" }, { edit: (state) => {
      state.plan!.submissions.find((s) => s.id === "faster-coins")!.changes = [{
        type: "add_problem", id: "p", kind: "look_into", title: "Trade?", detail: "Hm", about: [{ system: "pets" }],
        options: [{ label: "Yes", result: "Trading opens", changes: [{ type: "add_lesson", id: "l", appliesTo: "game", failed: "It broke", why: "HIDDEN WHY", instead: "Do this" }] }],
      }];
    } });
    const text = await p.page.locator(".sheet").textContent();
    for (const part of ["Yes", "Trading opens", "the whole game", "Do this", "HIDDEN WHY"]) expect(text).toContain(part);
  }, 60_000);

  it("keeps a long system name inside a narrow tab", async () => {
    const p = await open(goldPets, { width: 400, edit: (state) => {
      state.plan!.systems.find((s) => s.id === "pets")!.name = "Pets that follow you everywhere and never leave";
    } });
    expect((await p.check()).overflow).toEqual([]);
  }, 60_000);
});

describe("settling", () => {
  it("can settle a problem that was raised by mistake without touching a rule", async () => {
    const p = await open({ at: "problem", problem: "trade-cancelled" });
    await button(p, "Settle it and change nothing").click();
    await p.settle();
    expect(await sent(p)).toEqual([{ do: "settle", problem: "trade-cancelled", answer: null }]);
  }, 60_000);

  it("can do the same for a problem that names no rule", async () => {
    const p = await open({ at: "problem", problem: "trade-cancelled" }, { edit: (state) => {
      state.plan!.problems.find((x) => x.id === "trade-cancelled")!.about = [{ system: "trading" }];
    } });
    await button(p, "Settle it and change nothing").click();
    await p.settle();
    expect(await sent(p)).toEqual([{ do: "settle", problem: "trade-cancelled", answer: null }]);
  }, 60_000);

  it("will not let an answer reach something that is off limits", async () => {
    const p = await open({ at: "problem", problem: "equip-3-or-4" }, { edit: (state) => {
      state.plan!.problems[0]!.options[0]!.changes = [{ type: "edit_rule", system: "pets", rule: "fight", text: "Pets race" }];
    } });
    await p.page.getByRole("radio", { name: /3 pets, and a 4th/ }).click();
    await p.page.getByText("This answer can't be used now").waitFor();
    await button(p, "Change the rule for Pets").click({ force: true });
    await p.settle();
    expect(await sent(p)).toEqual([]);
    await button(p, /^Pets fight each other/).click();
    await button(p, "Reopen this rule").waitFor();
  }, 60_000);
});

describe("the whole game", () => {
  it("is on the home list and in search, and its lessons can be taken out", async () => {
    const p = await open();
    await button(p, /^For the whole game.*2 rules and 1 lesson/).click();
    await p.page.getByText("Everything works on a phone with one thumb").waitFor();
    await p.page.keyboard.press("Escape");
    await p.page.getByRole("searchbox").fill("one thumb");
    await button(p, /Everything works on a phone with one thumb/).click();
    expect(await p.page.locator("h1").textContent()).toBe("For the whole game");
    await button(p, "Back").click();
    expect(await p.page.locator("h1").textContent()).toBe("1 match");
    await p.page.getByRole("searchbox").fill("busy servers");
    await button(p, /Saving after every coin/).click();
    await button(p, /^More for "Save every/).click();
    await p.page.getByRole("menuitem", { name: /Take out this lesson/ }).click();
    await button(p, "Take it out").click();
    await p.settle();
    expect(await sent(p)).toEqual([{ do: "archive", kind: "lessons", id: "one-save-per-leave" }]);
    expect(p.errors).toEqual([]);
  }, 60_000);

  it("shows its rules in a plan without systems", async () => {
    const p = await open(undefined, { fixture: "empty", edit: (state) => { state.plan!.game.rules.push("No pay to win"); } });
    await button(p, /^For the whole game/).click();
    await p.page.getByText("No pay to win").waitFor();
  }, 60_000);

  it("lets the person write down what the game is about", async () => {
    const p = await open(undefined, { fixture: "empty" });
    await button(p, /^For the whole game.*Say what your game is about/).click();
    await button(p, "Edit the game's name and idea").click();
    await p.page.getByLabel("What is it about?").fill("Hatch pets and trade them");
    await button(p, "Save").click();
    await p.page.locator(".panel").getByText("Hatch pets and trade them").waitFor();
    expect(await sent(p)).toEqual([{ do: "editGame", pitch: "Hatch pets and trade them" }]);
  }, 60_000);

  it("edits, removes and reopens a rule for the whole game", async () => {
    const p = await open();
    const menuItem = (name: RegExp) => p.page.getByRole("menuitem", { name });
    await button(p, /^For the whole game/).click();
    await button(p, /^More for "Everything works on a phone/).click();
    await menuItem(/Edit the words/).click();
    await p.page.getByLabel("How should it work?").fill("Phones come first");
    await button(p, /^Save$/).click();
    await button(p, 'More for "Phones come first"').click();
    await menuItem(/Remove on purpose/).click();
    await button(p, "Remove it").click();
    await p.page.getByText("Write a short reason first").waitFor();
    await p.page.getByLabel("Why?").fill("Too strict");
    await button(p, "Remove it").click();
    await p.page.getByText(/Removed on purpose, .*Too strict/).waitFor();
    await button(p, 'Reopen "Phones come first"').click();
    await button(p, 'More for "Phones come first"').waitFor();
    const text = "Everything works on a phone with one thumb", next = "Phones come first";
    expect(await sent(p)).toEqual([{ do: "editGameRule", text, next }, { do: "removeGameRule", text: next, reason: "Too strict" }, { do: "reopenGameRule", text: next }]);
    expect(p.errors).toEqual([]);
  }, 60_000);
});

it("shows and takes out the lessons of a removed rule", async () => {
  const p = await open({ at: "removed", item: { kind: "rule", system: "pets", rule: "fight" } }, { edit: (state) => {
    state.plan!.lessons[0]!.appliesTo = { system: "pets", rule: "fight" };
  } });
  await button(p, /^More for "Move them/).click();
  await p.page.getByRole("menuitem", { name: /Take out this lesson/ }).waitFor();
}, 60_000);

describe("doing it without an agent", () => {
  it("starts a plan with the game's idea", async () => {
    const p = await open(undefined, { fixture: "first-run" });
    await p.page.getByLabel("What's your game called?").fill("Pet Game");
    await p.page.getByLabel("What is it about?").fill("Hatch pets");
    await button(p, "Create the plan").click();
    await p.settle();
    expect(await sent(p)).toEqual([{ do: "createPlan", name: "Pet Game", pitch: "Hatch pets", findNotes: true }]);
  }, 60_000);

  it("gives a system another icon, and sends nothing else", async () => {
    const p = await open({ at: "system", system: "pets" });
    await button(p, "More for Pets").click();
    await p.page.getByRole("menuitem", { name: /Edit name, description and icon/ }).click();
    expect(await p.page.getByLabel("Icon on the map").inputValue()).toBe("paw-print");
    await p.page.getByLabel("Icon on the map").selectOption("dog");
    await button(p, "Save").click();
    await p.settle();
    expect(await sent(p)).toEqual([{ do: "edit", changes: [{ type: "edit_system", system: "pets", icon: "dog" }] }]);
  }, 60_000);

  it("adds the first system from an empty plan and opens it", async () => {
    const p = await open(undefined, { fixture: "empty" });
    await button(p, "Add a system").click();
    await button(p, "Add the system").click();
    await p.page.getByText("Give it a name first.").waitFor();
    await p.page.getByLabel("Name").fill("Pets");
    await button(p, "Add the system").click();
    await expect.poll(() => p.page.locator("h1").textContent()).toBe("Pets");
    expect(await sent(p)).toEqual([{ do: "edit", changes: [{ type: "add_system", id: "pets", name: "Pets", summary: "", why: "", when: "ship" }] }]);
  }, 60_000);

  it("does not add a system the plan already has, or had", async () => {
    const p = await open();
    await button(p, "Add a system").click();
    await p.page.getByLabel("Name").fill("auto-clicker");
    await button(p, "Add the system").click();
    await p.page.getByText(/^Auto clicker: Removed on purpose/).waitFor();
    expect(await sent(p)).toEqual([]);
  }, 60_000);

  it("changes how two systems are connected, and sends only what changed", async () => {
    const p = await open({ at: "system", system: "eggs" }, { edit: (state) => {
      Object.assign(state.plan!.wires.find((w) => w.id === "eggs-pets")!, { effect: "gives", label: "gives" });
    } });
    await button(p, 'More for "Eggs gives Pets"').click();
    await p.page.getByRole("menuitem", { name: "Edit the connection" }).click();
    await p.page.getByLabel("What does Eggs do to Pets?").selectOption("turns_into");
    expect(await p.page.getByLabel("Words on the map").inputValue()).toBe("turns into");
    await p.page.getByLabel("Words on the map").fill("hatch into");
    await button(p, "Save").click();
    await p.settle();
    expect(await sent(p)).toEqual([{ do: "edit", changes: [{ type: "edit_wire", wire: "eggs-pets", effect: "turns_into", label: "hatch into" }] }]);
  }, 60_000);

  it("offers to connect the agent that is missing", async () => {
    const p = await open(undefined, { fixture: "calm" });
    expect(await button(p, "Connect Claude").count()).toBe(0);
    await button(p, "Connect Codex").click();
    await p.settle();
    expect(await sent(p)).toEqual([{ do: "connectAgent", agent: "codex" }]);
    expect(await button(p, "Connect Codex").count()).toBe(0);
  }, 60_000);
});
