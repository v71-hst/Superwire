import type { CreateView, PanelContext } from "../../shared/protocol";
import { capital, count, unsortedNotes, who } from "../text";
import { addStyles, button, buttons, busy, callout, el, field, group, icon, liveView, messageOf, notice, panel, row, switchRow, type Child } from "../ui";
import css from "./firstRun.css";

addStyles(css);

const LONGEST_NAME = 80;

/** Shown until this folder has a plan: name the game, make the plan, then connect Claude or Codex. */
export const createFirstRun: CreateView = (ctx) => {
  const suggested = capital(ctx.state().folder.replace(/[-_\s]+/g, " ").trim()).slice(0, LONGEST_NAME);
  let findNotes = true;
  let failure: string | null = null;
  /** Set from the click until it fails. Resolves to what went wrong, or null. */
  let creating: Promise<string | null> | null = null;

  const view = liveView(ctx, () => {
    const name = field({ label: "What's your game called?", value: suggested, key: "game-name" });
    if (name.input instanceof HTMLInputElement) name.input.maxLength = LONGEST_NAME;
    const pitch = field({
      label: "What is it about?", placeholder: "Such as: hatch pets, trade them and open new islands", multiline: true, key: "game-pitch",
      hint: "One or two sentences. Claude and Codex read them first. You can also do this later.",
    });
    const submit = button("Create the plan", null, { kind: "primary", wide: true, submit: true });
    if (creating) void busy(submit, creating);

    const create = (): void => {
      if (creating) return;
      if (!name.value()) {
        name.setError("Give your game a name first. You can use a working title.");
        return name.input.focus();
      }
      failure = null;
      creating = ctx.act({ do: "createPlan", name: name.value(), ...(pitch.value() ? { pitch: pitch.value() } : {}), findNotes }).then(() => null, (error: unknown) => {
        creating = null;
        failure = messageOf(error);
        view.redraw();
        return failure;
      });
      view.redraw();
    };

    return panel({
      centre: true, eyebrow: "Step 1 of 2", title: "Start your game plan",
      subtitle: "SuperWire keeps one plan of how your game should work, what's made and what not to do again. Claude and Codex read it before they build.",
    }, el("form", { class: "indent stack-l first-run-step", onsubmit: (event: SubmitEvent) => { event.preventDefault(); create(); } },
      name.element, pitch.element,
      switchRow({ title: "Look for old notes", detail: "Reads text notes in this folder, never your code", on: findNotes, onChange: (on) => { findNotes = on; view.redraw(); } }),
      failure && notice("circle-alert", "The plan was not created", failure),
      submit));
  });

  // The screen joins the page right after this returns. Typing should replace the suggested name.
  queueMicrotask(() => {
    const input = view.element.querySelector("input");
    input?.focus();
    input?.select();
  });

  return {
    element: view.element,
    dispose() {
      view.dispose();
      // main.ts swaps this screen for the map as soon as the plan exists, so the second step opens over it.
      if (creating && ctx.state().plan) openConnectStep(ctx, findNotes ? creating : null);
    },
  };
};

type Agent = "claude" | "codex";
const agentNames: Record<Agent, string> = { claude: "Claude", codex: "Codex" };

/** The second step. search is the notes search that began with the plan, or null if none was asked for. */
function openConnectStep(ctx: PanelContext, search: Promise<string | null> | null): void {
  let searching = search !== null;
  let searchFailure: string | null = null;
  let failure: { what: Agent | "retry"; text: string } | null = null;
  const working = new Map<Agent | "retry", Promise<unknown>>();

  /** Failures show here and not in a toast, which would be hidden under this step. */
  const run = (what: Agent | "retry"): void => {
    if (working.has(what)) return;
    failure = null;
    const action = what === "retry" ? ctx.act({ do: "retryConnection" }) : ctx.act({ do: "connectAgent", agent: what });
    working.set(what, action.catch((error: unknown) => {
      failure = { what, text: messageOf(error) };
    }).finally(() => {
      working.delete(what);
      view.redraw();
    }));
    view.redraw();
  };
  const actionButton = (what: Agent | "retry", label: string, spoken: string, wide = false): HTMLButtonElement => {
    const node = button(label, () => run(what), { key: what, wide });
    node.setAttribute("aria-label", spoken);
    const work = working.get(what);
    if (work) void busy(node, work);
    return node;
  };

  const isConnected = (agent: Agent): boolean => ctx.state().agents.some((a) => a.connected && who(a.name) === agentNames[agent]);
  const agentRow = (agent: Agent): HTMLElement => {
    const name = agentNames[agent];
    const again = failure?.what === agent;
    return row({
      title: name,
      trail: isConnected(agent)
        // It shares the button's key, so focus moves here when it takes the button's place.
        ? el("span", { class: "first-run-connected", key: agent, tabIndex: -1 }, icon("check", "small"), "Connected")
        : actionButton(agent, again ? "Try again" : "Connect", again ? `Try to connect ${name} again` : `Connect ${name}`),
    });
  };

  const notesFound = (found: number): Child => {
    if (found > 0) return callout("notebook-pen", `${count(found, "old note")} found`, "Next, say which are still true. Your files won't change.");
    if (searching) {
      const looking = callout("loader-circle", "Looking for old notes", "You can connect while this runs.");
      looking.querySelector(".icon")?.classList.add("spinner");
      return looking;
    }
    if (searchFailure) return notice("circle-alert", "Old notes could not be read", `${searchFailure} Your plan was created and is safe.`);
    return search && callout("notebook-pen", "No old notes found", "Your map starts empty. You can add the first system there, or ask Claude or Codex to.");
  };

  const view = liveView(ctx, () => {
    const { plan, connectionError } = ctx.state();
    if (!plan) return null;
    const found = unsortedNotes(plan);
    const anyConnected = isConnected("claude") || isConnected("codex"), allConnected = isConnected("claude") && isConnected("codex");
    const leave = (notes: boolean) => (): void => {
      node.close();
      if (notes) ctx.go({ at: "notes" });
    };
    return panel({
      centre: true, eyebrow: "Step 2 of 2", title: "Connect Claude or Codex",
      subtitle: "Your plan is ready. Connect whoever helps you build, so they read it first and report back to you.",
      // Pinned, so the way on stays in view when the tab is short.
      foot: buttons(
        button("Open the map", leave(false), { kind: found > 0 || searching ? "plain" : "primary" }),
        found > 0 && button(`Sort ${count(found, "old note")}`, leave(true), { kind: "primary" })),
    }, el("div", { class: "indent stack-l first-run-step" },
      connectionError
        ? notice("unplug", failure?.what === "retry" ? "Claude and Codex still can't connect" : "Claude and Codex can't connect",
          failure?.what === "retry" ? failure.text : connectionError, actionButton("retry", "Try again", "Try again", true))
        : el("div", { class: "stack" },
          group("Who helps you build?", [agentRow("claude"), agentRow("codex")]),
          failure && failure.what !== "retry" && notice("circle-alert", `${agentNames[failure.what]} was not connected`, failure.text),
          !allConnected && el("div", { class: "stack-s small muted" },
            el("p", null, "VS Code asks you before anything changes. After that, start a new Claude or Codex session in this folder."),
            !anyConnected && el("p", null, "Not now? You can also connect from the map."))),
      notesFound(found)));
  });
  void search?.then((problem) => {
    searching = false;
    searchFailure = problem;
    view.redraw();
  });

  const node = el("dialog", {
    class: "app first-run", "aria-label": "Connect Claude or Codex",
    onclose: () => {
      view.dispose();
      node.remove();
      document.querySelector<HTMLElement>(".screens h1")?.focus({ preventScroll: true });
    },
  }, el("div", { class: "screens" }, view.element));
  document.body.append(node);
  node.showModal();
  node.querySelector("h1")?.focus();
}
