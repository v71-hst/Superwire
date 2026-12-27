// The game document in the real panel page: starting, reading, writing and turning words into rules.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HumanAction, Route } from "../src/shared/protocol";
import { openPanel } from "./harness/panel.mjs";

let panel: Awaited<ReturnType<typeof openPanel>>;
let opened = false;
type Options = NonNullable<Parameters<typeof openPanel>[0]>;
async function open(options: Options = {}, section?: string): Promise<typeof panel> {
  const route: Route = { at: "document", ...(section ? { section } : {}) };
  panel = await openPanel({ fixture: "written", route, reducedMotion: true, ...options });
  panel.page.setDefaultTimeout(8_000);
  opened = true;
  return panel;
}
beforeEach(() => { opened = false; });
afterEach(async () => {
  if (!opened) return;
  // The browser itself adds a style when a list becomes text again, and the security policy leaves it out. Nothing is lost.
  const errors = panel.errors.filter((text) => !text.startsWith("Applying inline style violates"));
  await panel.close();
  expect(errors).toEqual([]);
});

const sent = (): Promise<HumanAction[]> => panel.page.evaluate(() => window.sentActions);
const button = (name: string | RegExp) => panel.page.getByRole("button", { name, ...(typeof name === "string" ? { exact: true } : {}) }).first();
const text = (section: string) => panel.page.locator(`[data-key="text of ${section}"]`);
const write = () => button("Write").click();
/** What was saved last for a section. */
const lastSaved = async (section: string) => (await sent()).filter((a) => a.do === "writeSection" && a.section === section).at(-1) as Extract<HumanAction, { do: "writeSection" }> | undefined;
/** Selects these words, which have to be in one piece of text. */
const select = (section: string, words: string) => text(section).evaluate((field, wanted) => {
  const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.nodeValue!.indexOf(wanted);
    if (at < 0) continue;
    (field as HTMLElement).focus();
    getSelection()!.setBaseAndExtent(node, at, node, at + wanted.length);
    return;
  }
  throw new Error(`"${wanted}" is not there`);
}, words);
/** A clean place to type in: the section about quests, which has no words yet. */
async function openEmpty() {
  await open({}, "quests-text");
  await write();
  await text("quests-text").click();
}

describe("starting", () => {
  it("offers three ways, and opens what was made from the plan to read", async () => {
    await open({ fixture: "tidebreak" });
    for (const name of [/Start from your plan/, /Open a file you already have/, /Start with a blank page/]) expect(await button(name).count()).toBe(1);
    await button(/Start from your plan/).click();
    await panel.page.getByRole("heading", { name: "Rebirth" }).waitFor();
    expect(await sent()).toEqual([{ do: "startDocument", from: "plan" }]);
    expect(await button("Read").getAttribute("aria-pressed")).toBe("true");
  }, 60_000);

  it("lets you type at once on a blank page", async () => {
    await open({ fixture: "tidebreak" });
    await button(/blank page/).click();
    await text("the-idea").waitFor();
    await panel.page.keyboard.type("Small islands.");
    await panel.settle();
    await expect.poll(() => lastSaved("the-idea")).toEqual({ do: "writeSection", section: "the-idea", was: { text: "" }, now: { text: "Small islands." } });
  }, 60_000);

  it("says what was left out of a file, and stays usable when it could not be opened", async () => {
    await open({ fixture: "tidebreak" });
    await button(/Open a file/).click();
    await panel.page.getByText("3 pictures were left out").waitFor();
    await panel.close();
    await open({ fixture: "tidebreak", fail: ["openDocument"] });
    await button(/Open a file/).click();
    await panel.page.getByText("Your document was not started").waitFor();
    await button(/Start from your plan/).click();
    await panel.page.getByRole("heading", { name: "Pets", exact: true }).waitFor();
  }, 60_000);

  it("does not offer to start from a plan without systems", async () => {
    await open({ fixture: "empty" });
    expect(await button(/Start from your plan/).count()).toBe(0);
  }, 60_000);
});

describe("reading", () => {
  it("shows headings, nested lists and the rules, and leads to a problem and back to the same place", async () => {
    await open({}, "pets-text");
    const { page } = panel;
    expect(await page.locator(".doc-writing ul ul li").allTextContents()).toEqual(["Also while you stand in a bus"]);
    expect(await page.locator(".doc-writing ol li").count()).toBe(3);
    expect(await page.locator(".doc-writing strong").first().textContent()).toBe("Calm");
    expect(await page.locator("[contenteditable]").count()).toBe(0);
    const pets = page.locator('[data-section="pets-text"]');
    expect(await pets.locator(".doc-words").allTextContents()).toContain("You can equip 3 at a time");
    // What was put on hold or removed is not a rule to read here.
    expect(await pets.locator(".doc-words").allTextContents()).not.toContain("Pets fight each other");
    expect(await page.locator(".doc-contents .is-here").textContent()).toContain("Pets");
    const top = await page.locator(".doc-scroll").evaluate((node) => node.scrollTop);
    expect(top).toBeGreaterThan(100);
    await pets.getByRole("button", { name: "Contradicts Shop" }).click();
    await page.getByRole("heading", { name: "3 pets or 4?" }).first().waitFor();
    await button("Back").click();
    await page.locator(".doc-scroll").waitFor();
    await panel.settle();
    expect(await page.locator(".doc-scroll").evaluate((node) => node.scrollTop)).toBe(top);
  }, 60_000);

  it("goes to a section, changes the text size, hides the rules and finds words", async () => {
    await open();
    const { page } = panel;
    expect(await page.locator(".doc-contents .is-here").textContent()).toBe("The idea");
    await page.locator(".doc-contents").getByRole("button", { name: "Zones" }).click();
    await panel.settle();
    expect(await page.locator(".doc-contents .is-here").textContent()).toBe("Zones");
    await button("Text size and rules").click();
    await button("Large").click();
    expect(await page.locator(".doc").evaluate((node) => getComputedStyle(node).fontSize)).toBe("20px");
    await page.getByRole("switch", { name: /Show rules/ }).click();
    expect(await page.locator(".doc-rules").count()).toBe(0);
    await page.keyboard.press("Escape");
    await panel.settle();
    await page.keyboard.press("/");
    await page.keyboard.type("beach gold");
    await page.keyboard.press("Enter");
    expect(await page.locator(".doc-found").textContent()).toContain("someone with a gold pet");
    await expect.poll(() => page.locator(".popover").count()).toBe(0);
  }, 60_000);

  it("keeps words selected when something else in the plan changes", async () => {
    await open();
    const { page } = panel;
    await page.locator(".doc-writing p").first().selectText();
    await page.evaluate(() => window.changeState((state) => { state.agents = []; }));
    await panel.settle();
    expect(await page.evaluate(() => getSelection()!.toString())).toContain("small islands");
  }, 60_000);

  it("follows along in a narrow tab, where the whole tab scrolls", async () => {
    await open({ width: 480 }, "zones-text");
    expect(await panel.page.locator(".doc-contents .is-here").textContent()).toBe("Zones");
    const [bar, title] = await Promise.all([panel.page.locator(".doc-bar").boundingBox(), panel.page.getByRole("heading", { name: "Zones", exact: true }).boundingBox()]);
    expect(title!.y).toBeGreaterThanOrEqual(bar!.y + bar!.height);
  }, 60_000);

  it.each([["dark", 1280], ["light", 480], ["hc", 700]] as const)("fits in the %s theme at %i px, to read and to write", async (theme, width) => {
    await open({ theme, width });
    expect(await panel.check()).toEqual({ overflow: [], smallText: [] });
    await write();
    await panel.settle();
    expect(await panel.check()).toEqual({ overflow: [], smallText: [] });
  }, 60_000);
});

describe("writing", () => {
  it("saves by itself, only what changed, and never anything before you type", async () => {
    await open({}, "eggs-text");
    await write();
    await text("eggs-text").click();
    await text("coins-text").click();
    await panel.settle();
    expect(await sent()).toEqual([]);
    await panel.page.keyboard.press("Control+End");
    await panel.page.keyboard.type(" It adds up.");
    await expect.poll(async () => (await lastSaved("coins-text"))?.now).toEqual({ text: "Coins lie on the sand in small groups, so walking always pays a little. It adds up." });
    await panel.page.getByText("Saved just now").waitFor();
    expect((await sent()).every((a) => a.do === "writeSection" && a.section === "coins-text")).toBe(true);
  }, 60_000);

  it("keeps the caret and every letter while saves come back", async () => {
    await openEmpty();
    const words = "Quests are small jobs that you can finish while you walk to the next egg, and they never run out of time.";
    await panel.page.keyboard.type(words, { delay: 25 });
    await expect.poll(async () => (await lastSaved("quests-text"))?.now.text, { timeout: 5000 }).toBe(words);
    expect((await sent()).length).toBeGreaterThan(1);
    expect(await text("quests-text").textContent()).toBe(words);
  }, 60_000);

  it("makes lists, sub-headings, bold and italic words the way you type them", async () => {
    await openEmpty();
    const { page } = panel, { keyboard } = page;
    await keyboard.type("# Rewards");
    await keyboard.press("Enter");
    await keyboard.type("You get ");
    await keyboard.press("Control+b");
    await keyboard.type("coins");
    await keyboard.press("Control+b");
    await keyboard.type(" and ");
    await keyboard.press("Control+i");
    await keyboard.type("fun");
    await keyboard.press("Control+i");
    await keyboard.press("Enter");
    await keyboard.type("- First");
    await keyboard.press("Enter");
    await keyboard.press("Tab");
    await keyboard.type("Inside");
    await keyboard.press("Enter");
    await keyboard.press("Shift+Tab");
    await keyboard.type("Second");
    await expect.poll(async () => (await lastSaved("quests-text"))?.now.text, { timeout: 5000 })
      .toBe("### Rewards\n\nYou get **coins** and *fun*\n\n- First\n    - Inside\n- Second");
    // Read shows the same thing.
    await button("Read").click();
    const section = page.locator('[data-section="quests-text"]');
    expect(await section.locator("h3").textContent()).toBe("Rewards");
    expect(await section.locator("ul ul li").textContent()).toBe("Inside");
  }, 60_000);

  it("changes a line with the buttons above the page", async () => {
    await openEmpty();
    const { page } = panel;
    const pick = async (name: string) => {
      await page.locator(".doc-kind").click();
      await page.getByRole("menuitem", { name }).click();
    };
    const saved = () => expect.poll(async () => (await lastSaved("quests-text"))?.now.text, { timeout: 5000 });
    await page.keyboard.type("Three jobs");
    await pick("Sub-heading");
    expect(await page.locator(".doc-kind").textContent()).toBe("Sub-heading");
    await saved().toBe("### Three jobs");
    await pick("Numbered list");
    await saved().toBe("1. Three jobs");
    await pick("Bulleted list");
    await saved().toBe("- Three jobs");
    await pick("Normal text");
    await saved().toBe("Three jobs");
  }, 60_000);

  it("pastes words with their headings and lists, and nothing that could run", async () => {
    await openEmpty();
    const { page } = panel;
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/html", `<style>p{color:red}</style><h1 onclick="x()">Plan &lt;b&gt;</h1><p style="font-weight:700">Bold <a href="javascript:alert(1)">link</a></p>
        <img src=x onerror="window.hacked = true"><script>window.hacked = true</script><ul><li>One<ul><li>Two</li></ul></li></ul>`);
      document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect.poll(async () => (await lastSaved("quests-text"))?.now.text, { timeout: 5000 }).toBe("### Plan <b>\n\n**Bold link**\n\n- One\n    - Two");
    expect(await text("quests-text").locator("img, script, style, a, [onclick], [style]").count()).toBe(0);
    expect(await page.evaluate(() => "hacked" in window)).toBe(false);
    await page.keyboard.press("Control+z");
    expect(await text("quests-text").textContent()).toBe("");
  }, 60_000);

  it("changes the title, but never leaves a section without one", async () => {
    await open({}, "eggs-text");
    await write();
    const title = panel.page.getByRole("textbox", { name: "Title of this section" }).nth(2);
    await title.fill("");
    await title.blur();
    expect(await title.textContent()).toBe("Eggs");
    expect(await sent()).toEqual([]);
    await title.fill("Eggs and nests");
    await title.blur();
    await panel.page.locator(".doc-contents").getByText("Eggs and nests").waitFor();
    expect(await sent()).toEqual([{ do: "writeSection", section: "eggs-text", was: { title: "Eggs" }, now: { title: "Eggs and nests" } }]);
  }, 60_000);

  it("takes over words from elsewhere, unless you were writing there too", async () => {
    await open({}, "eggs-text");
    await write();
    const change = (id: string, words: string) => panel.page.evaluate(([section, next]) => window.changeState((state) => {
      state.plan!.sections.find((s) => s.id === section)!.text = next!;
    }), [id, words]);
    await change("shop-text", "Written elsewhere.");
    await expect.poll(() => text("shop-text").textContent()).toBe("Written elsewhere.");
    await text("eggs-text").click();
    await panel.page.keyboard.press("Control+End");
    await panel.page.keyboard.type(" Mine.");
    await change("eggs-text", "Theirs.");
    await panel.page.getByText("This section was changed somewhere else too").waitFor();
    expect(await text("eggs-text").textContent()).toMatch(/Mine\.$/);
    await panel.settle();
    await panel.settle();
    expect(await sent()).toEqual([]);
    await button("Keep my words").click();
    await expect.poll(async () => await lastSaved("eggs-text")).toMatchObject({ was: { text: "Theirs." }, now: { text: expect.stringMatching(/Mine\.$/) } });
    await panel.settle();
    expect(await panel.page.getByText("This section was changed somewhere else too").count()).toBe(0);
  }, 60_000);

  it("still does what you click straight after typing", async () => {
    await open({}, "eggs-text");
    await write();
    await text("eggs-text").click();
    await panel.page.keyboard.type("New ");
    // Longer than a save takes, so it comes back while the button is down.
    await panel.page.locator('[data-section="eggs-text"]').getByRole("button", { name: "Open Eggs" }).click({ delay: 400 });
    await panel.page.getByRole("heading", { name: "Eggs", exact: true }).first().waitFor();
    await panel.page.locator(".doc-scroll").waitFor({ state: "detached" });
    expect((await lastSaved("eggs-text"))?.now.text).toContain("New ");
  }, 60_000);

  it("says when words are not saved, and offers them again when you leave", async () => {
    await open({ fail: ["writeSection"] }, "eggs-text");
    await write();
    await text("eggs-text").click();
    await panel.page.keyboard.type("New ");
    await panel.page.getByText("Your last words are not saved").waitFor();
    expect(await text("eggs-text").textContent()).toContain("New ");
    await button("Back").click();
    await panel.page.getByText('Your last words in "Eggs" were not saved.').waitFor();
    expect(await button("Copy them").count()).toBe(1);
  }, 60_000);
});

describe("rules from words", () => {
  it("moves a sentence into the rules of its system", async () => {
    await open({}, "trading-text");
    await write();
    await select("trading-text", "Both players see the same table.");
    await button("Make it a rule in Trading").click();
    await panel.page.locator(".doc-words", { hasText: "Both players see the same table" }).waitFor();
    expect(await sent()).toEqual([{
      do: "makeRule", section: "trading-text", system: "trading", rule: "Both players see the same table",
      was: { text: expect.stringContaining("Both players see") }, now: { text: expect.stringContaining("on the table. Accept stays grey") },
    }]);
  }, 60_000);

  it("puts the sentence back when the plan refuses the rule", async () => {
    await open({ fail: ["makeRule"] }, "trading-text");
    await write();
    const before = await text("trading-text").textContent();
    await select("trading-text", "Both players see the same table.");
    await panel.page.keyboard.press("Control+Enter");
    await panel.page.getByRole("alert").waitFor();
    expect(await text("trading-text").textContent()).toBe(before);
    await panel.settle();
    expect((await sent()).map((a) => a.do)).toEqual(["makeRule"]);
  }, 60_000);

  it("asks which system a sentence of the idea belongs to, and leaves it in the text", async () => {
    await open({});
    await write();
    await select("the-idea", "pick up a few coins");
    await button("Make it a rule in...").click();
    await panel.page.getByRole("menuitem", { name: "Coins" }).click();
    await panel.page.getByText("Added to the rules of Coins").waitFor();
    expect(await sent()).toEqual([{ do: "makeRule", section: "the-idea", system: "coins", rule: "Pick up a few coins", was: {}, now: {} }]);
    expect(await text("the-idea").textContent()).toContain("pick up a few coins");
  }, 60_000);
});

describe("sections", () => {
  it("writes about a system from the map, and adds a section of your own", async () => {
    await open();
    await button(/Rebirth/).click();
    await panel.page.locator('[data-section="rebirth-text"] .doc-words').first().waitFor();
    expect(await sent()).toMatchObject([{ do: "edit", changes: [{ type: "add_section", id: "rebirth-text", title: "Rebirth", system: "rebirth", text: expect.stringContaining("Start over") }] }]);
    expect(await panel.page.getByText("not written about").count()).toBe(0);
    await button("Add a section").click();
    await panel.page.getByLabel("What is it about?").fill("The story");
    await button("Add it").click();
    await panel.page.locator('[data-section="the-story-text"]').waitFor();
    await panel.settle();
    await panel.page.keyboard.type("Once upon a tide.");
    await expect.poll(async () => (await lastSaved("the-story-text"))?.now.text, { timeout: 5000 }).toBe("Once upon a tide.");
  }, 60_000);

  it("moves a section, removes it and puts it back where it was", async () => {
    await open({}, "eggs-text");
    await write();
    const names = () => panel.page.locator(".doc-contents li .doc-jump").allTextContents();
    const more = async (item: string) => {
      await button("More for Eggs").click();
      await panel.page.getByRole("menuitem", { name: item }).click();
      await panel.settle();
    };
    await more("Move up");
    expect((await names()).slice(0, 3)).toEqual(["The idea", "Eggs", "Pets"]);
    await more("Move down");
    expect((await names()).slice(0, 3)).toEqual(["The idea", "Pets", "Eggs"]);
    await more("Remove this section");
    await button("Remove the section").click();
    await panel.settle();
    expect(await names()).not.toContain("Eggs");
    await button("Put it back").click();
    await panel.settle();
    expect((await names()).slice(0, 4)).toEqual(["The idea", "Pets", "Eggs", "Coins"]);
  }, 60_000);

  it("shows what Claude wrote before you approve it", async () => {
    await open({ route: { at: "submission", submission: "about-rebirth" } });
    const { page } = panel;
    await page.getByText("the sea offers you a deal").waitFor();
    expect(await page.locator("body").textContent()).not.toMatch(/undefined|add_section|edit_section|- You wake/);
    await button(/^Approve/).click();
    await panel.settle();
    expect(await sent()).toEqual([{ do: "approve", submission: "about-rebirth" }]);
  }, 60_000);
});
