import type { Page } from "playwright-core";
import type { Route } from "../../src/shared/protocol";

export function openPanel(options?: {
  fixture?: string; route?: Route; theme?: "dark" | "light" | "hc" | "hc-light"; width?: number; height?: number; scale?: number;
  fail?: string[]; reducedMotion?: boolean;
}): Promise<{
  page: Page;
  /** Console and page errors so far. */
  errors: string[];
  /** Waits for answers and motion to finish. */
  settle(): Promise<void>;
  check(): Promise<{ overflow: string[]; smallText: string[] }>;
  close(): Promise<void>;
}>;
