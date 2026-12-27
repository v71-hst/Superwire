import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { planSchema } from "../src/core/schema";
import type { Plan } from "../src/shared/types";

/** What was put away of one kind. Nothing in SuperWire reads it back, so only tests need this. */
export async function readArchive<K extends keyof Omit<Plan, "game" | "layout">>(root: string, kind: K): Promise<Plan[K]> {
  const folder = join(root, ".superwire", "archive", kind);
  const names = (await readdir(folder)).filter((name) => name.endsWith(".json")).sort();
  const items = await Promise.all(names.map(async (name) => JSON.parse(await readFile(join(folder, name), "utf8")) as unknown));
  return planSchema.shape[kind].parse(items) as Plan[K];
}
