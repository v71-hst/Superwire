// The list behind SuperWire's button in VS Code's side bar: what needs the person, each a click away from its screen.
// It only opens things. Deciding happens in the map.

import * as vscode from "vscode";
import type { PanelState, Route } from "../shared/protocol";
import type { Problem } from "../shared/types";
import { count, needsYou, openProblems, problemSubtitle, unsortedNotes, waitingSubmissions, who } from "../webview/text";
import type { Session } from "./session";

/** What a row hands to the "superwire.open" command. */
export interface OpenTarget { game: string; route: Route }

export function readTarget(value: unknown): OpenTarget | null {
  // The button above an editor calls the same command with that editor's address.
  return typeof value === "object" && value !== null && "game" in value && "route" in value ? value as OpenTarget : null;
}

interface Game { key: string; name: string; state: PanelState | null; stop(): void }
type Row = { game: Game } | { item: vscode.TreeItem };

export interface SideBar extends vscode.Disposable {
  watch(key: string, name: string, session: Session): void;
  forget(key: string): void;
}

export function createSideBar(): SideBar {
  const games = new Map<string, Game>();
  const changed = new vscode.EventEmitter<void>();

  /** Folders without a plan are left out, so the "start here" words show instead. */
  const planned = (): Game[] => [...games.values()].filter((game) => game.state?.plan);

  const view = vscode.window.createTreeView<Row>("superwire.needsYou", {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getTreeItem(row) {
        if ("item" in row) return row.item;
        const item = new vscode.TreeItem(row.game.name, vscode.TreeItemCollapsibleState.Expanded);
        item.id = row.game.key;
        return item;
      },
      getChildren(row) {
        if (row) return "game" in row ? rows(row.game) : [];
        const all = planned();
        return all.length === 1 ? rows(all[0]!) : all.map((game) => ({ game }));
      },
    },
  });

  function refresh(): void {
    const total = planned().reduce((sum, { state }) => sum + needsYou(state!), 0);
    view.badge = total > 0 ? { value: total, tooltip: count(total, "thing needs you", "things need you") } : undefined;
    changed.fire();
  }

  function forget(key: string): void {
    games.get(key)?.stop();
    if (games.delete(key)) refresh();
  }

  return {
    watch(key, name, session) {
      forget(key);
      const game: Game = { key, name, state: null, stop: () => undefined };
      const show = (state: PanelState): void => {
        if (games.get(key) !== game) return;
        game.state = state;
        refresh();
      };
      games.set(key, game);
      game.stop = session.onState(show);
      // A plan that cannot be read is explained when the map opens.
      session.state().then(show, () => undefined);
    },
    forget,
    dispose() {
      for (const game of games.values()) game.stop();
      games.clear();
      view.dispose();
      changed.dispose();
    },
  };
}

function rows(game: Game): Row[] {
  const { state } = game, plan = state?.plan;
  if (!plan) return [];
  const row = (label: string, description: string, icon: vscode.ThemeIcon, route: Route): Row => {
    const item = new vscode.TreeItem(label);
    item.description = description;
    item.tooltip = `${label}\n${description}`;
    item.iconPath = icon;
    const target: OpenTarget = { game: game.key, route };
    item.command = { command: "superwire.open", title: "Open", arguments: [target] };
    return { item };
  };
  const icon = (id: string, color?: string): vscode.ThemeIcon => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
  const problems = (kind: Problem["kind"]): Row[] => openProblems(plan).filter((p) => p.kind === kind).map((p) => row(
    `${p.no}. ${p.title}`, problemSubtitle(plan, p),
    kind === "contradicts" ? icon("error", "charts.red") : icon("question", "charts.yellow"), { at: "problem", problem: p.id }));

  const list = [
    ...(state.connectionError ? [row("Claude and Codex can't connect", "Open the map to try again", icon("debug-disconnect"), { at: "map" })] : []),
    ...state.outsideEdits.filter((e) => e.broken).map((e) => row("A plan file can't be read", e.path, icon("warning"), { at: "map" })),
    ...problems("contradicts"),
    ...problems("look_into"),
    ...waitingSubmissions(plan).map((s) => row(s.title, `To approve, from ${who(s.by)}`, icon(s.kind === "report" ? "tools" : "edit"), { at: "submission", submission: s.id })),
    ...state.outsideEdits.filter((e) => !e.broken).map((e) => row("Edited outside SuperWire", e.path, icon("file"), { at: "map" })),
    ...(plan.notes.length > 0 ? [row(unsortedNotes(plan) > 0 ? "Sort your old notes" : "Finish your old notes", `${unsortedNotes(plan)} left to sort`, icon("note"), { at: "notes" })] : []),
  ];
  return list.length > 0 ? list : [row("Nothing needs you", "Open the map", icon("check"), { at: "map" })];
}
