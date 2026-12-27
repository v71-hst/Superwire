// Whole flows in the real panel page, with a fake extension behind it.

import { afterEach, expect, it } from "vitest";
import { openPanel } from "./harness/panel.mjs";

let panel: Awaited<ReturnType<typeof openPanel>> | undefined;
afterEach(async () => { await panel?.close(); panel = undefined; });

it("takes the connections to a removed system out from the problem about them", async () => {
  panel = await openPanel();
  const { page } = panel;
  await page.evaluate(() => window.changeState((state) => {
    const plan = state.plan!;
    const pets = plan.systems.find((s) => s.id === "pets")!;
    Object.assign(pets, { status: "removed", statusNote: { at: new Date().toISOString(), reason: "Too slow" } });
    plan.problems.push({
      id: "loose", rev: 1, no: 90, kind: "contradicts", title: "Pets was removed, but others lead to it", detail: "Take them out.",
      about: [{ system: "eggs" }, { system: "pets" }], options: [], source: "check", key: "off-limits:pets:removed", status: "open",
    });
  }));
  await page.getByRole("button", { name: /Pets was removed, but others/ }).first().click();
  // A new rule would settle the problem without solving it.
  expect(await page.locator("textarea").count()).toBe(0);
  await page.getByRole("button", { name: /^Take the (connection|\d+ connections) out$/ }).click();
  await panel.settle();
  const sent = await page.evaluate(() => window.sentActions);
  expect(sent.length).toBeGreaterThan(0);
  for (const action of sent) expect(action).toMatchObject({ do: "setStatus", item: { kind: "wire" }, status: "removed", reason: "Pets was removed: Too slow" });
  expect(panel.errors).toEqual([]);
}, 60_000);

it("edits a walkthrough in place, and does not mistake an unchanged one for a draft", async () => {
  const walk = await openWalk();
  const { page } = walk;
  const edit = async () => {
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Edit this walkthrough" }).click();
  };
  await edit();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  expect(await page.getByText(/Keep (editing|writing)/).count()).toBe(0);
  await edit();
  await page.getByLabel("What is the player doing?").fill("A better name");
  await page.getByRole("button", { name: "Save the changes" }).click();
  await walk.settle();
  expect(await page.evaluate(() => window.sentActions)).toMatchObject([{ do: "editWalkthrough", name: "A better name" }]);
  await page.getByRole("heading", { name: "A better name" }).first().waitFor();
  expect(walk.errors).toEqual([]);
}, 60_000);

async function openWalk() {
  const { tidebreak } = await import("./fixtures/tidebreak");
  panel = await openPanel({ route: { at: "walkthrough", walkthrough: tidebreak().plan!.walkthroughs[0]!.id } });
  return panel;
}
