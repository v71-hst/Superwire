/*
Takes a picture of the panel, with a fake extension behind it. Nothing outside this folder is touched.

  node test/harness/shot.mjs <picture.png> [options]

  --fixture <name>   tidebreak (default), written, cant-connect, broken-file, calm, empty, first-run, large
                     or loading.
                     From test/fixtures/tidebreak.ts
  --route <route>    map (default), notes, document, document:<section>, problem:<id>, system:<id>, submission:<id>, walkthrough:<id>,
                     removed:system:<id>, removed:rule:<system>:<rule> or removed:wire:<id>
  --theme <name>     dark (default), light, hc or hc-light
  --size <w>x<h>     1280x800 by default. Under 900 wide shows the stacked layout
  --scale <n>        Pixel density, 1 by default
  --fail <action>    The fake extension refuses this action, such as approve, or all. Can be repeated
  --reduced-motion   As if the person asked for less motion
  --do <step>        Does something before the picture. Can be repeated, runs in order:
                       click:<words>    the first button, choice or menu item with this name
                       css:<selector>   clicks the first match
                       at:<x>,<y>       clicks a spot, such as a card on the map
                       type:<text>      types where the focus is
                       press:<key>      such as Escape, Tab, / or Control+Enter

Examples
  node test/harness/shot.mjs %TEMP%/map.png
  node test/harness/shot.mjs %TEMP%/pets.png --route system:pets --theme light --size 700x900
  node test/harness/shot.mjs %TEMP%/next.png --route submission:gold-pets --do "click:Approve 3 changes"
  node test/harness/shot.mjs %TEMP%/refused.png --route submission:gold-pets --fail approve --do "click:Approve 3 changes"

Prints console errors, anything that runs out sideways, text under 12 px, and the actions the panel sent.
Exits with 1 when it found one of the first three. To drive the page from a test, import openPanel from panel.mjs.
Take pictures into a temporary folder, not the project.
*/

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openPanel } from "./panel.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    fixture: { type: "string" }, route: { type: "string", default: "map" }, theme: { type: "string" }, size: { type: "string", default: "1280x800" },
    scale: { type: "string", default: "1" }, fail: { type: "string", multiple: true }, do: { type: "string", multiple: true, default: [] }, "reduced-motion": { type: "boolean", default: false },
  },
});
const [picture] = positionals;
const size = /^(\d+)x(\d+)$/.exec(values.size);
if (!picture || !size) {
  console.error('Use: node test/harness/shot.mjs <picture.png> [--route system:pets] [--size 1280x800]. The top of the file explains the rest.');
  process.exit(2);
}

const panel = await openPanel({
  fixture: values.fixture, theme: values.theme, route: readRoute(values.route), fail: values.fail,
  width: Number(size[1]), height: Number(size[2]), scale: Number(values.scale), reducedMotion: values["reduced-motion"],
});
try {
  for (const step of values.do) {
    await act(panel.page, step);
    await panel.settle();
  }
  const file = resolve(picture);
  await mkdir(dirname(file), { recursive: true });
  await panel.page.screenshot({ path: file });
  const { overflow, smallText } = await panel.check();
  const sent = await panel.page.evaluate(() => window.sentActions.map((a) => JSON.stringify(a)));
  report("Console errors", panel.errors);
  report("Sideways overflow", overflow);
  report("Text under 12 px", smallText);
  report("Actions sent", sent);
  console.log(`Saved ${file}`);
  if (panel.errors.length + overflow.length + smallText.length > 0) process.exitCode = 1;
} finally {
  await panel.close();
}

function report(title, lines) {
  console.log(`${title}: ${lines.length === 0 ? "none" : ""}`);
  for (const line of lines.slice(0, 20)) console.log(`  ${line}`);
  if (lines.length > 20) console.log(`  and ${lines.length - 20} more`);
}

function readRoute(text) {
  const [at, a, b, c] = text.split(":");
  if (at === "map" || at === "notes") return { at };
  if (at === "document") return { at, ...(a ? { section: a } : {}) };
  if (["problem", "system", "submission", "walkthrough"].includes(at) && a) return { at, [at]: a };
  if (at === "removed" && a === "rule" && b && c) return { at, item: { kind: "rule", system: b, rule: c } };
  if (at === "removed" && (a === "system" || a === "wire") && b) return { at, item: { kind: a, [a]: b } };
  throw new Error(`"${text}" is not a route. The top of shot.mjs lists them.`);
}

async function act(page, step) {
  const at = step.indexOf(":");
  const [kind, what] = [step.slice(0, at), step.slice(at + 1)];
  if (kind === "click") {
    const named = ["button", "menuitem", "radio", "link"].map((role) => page.getByRole(role, { name: what }));
    return named.reduce((all, one) => all.or(one)).first().click({ timeout: 3000 });
  }
  if (kind === "css") return page.locator(what).first().click({ timeout: 3000 });
  if (kind === "at") return page.mouse.click(...what.split(",").map(Number));
  if (kind === "type") return page.keyboard.type(what);
  if (kind === "press") return page.keyboard.press(what);
  throw new Error(`"${step}" is not a step. The top of shot.mjs lists them.`);
}
