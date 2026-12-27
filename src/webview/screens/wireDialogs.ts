// The questions a person answers to connect two systems, or to change how they are connected.

import type { PanelContext } from "../../shared/protocol";
import type { Effect, Id, Plan, Wire } from "../../shared/types";
import { effectText, newWireId, systemName } from "../text";
import { dialog, field, selectField, type Child } from "../ui";

interface WireFields { elements: Child[]; effect(): Effect; label(): string }

/** The words a connection gets when the person writes none. */
const usual = (effect: Effect): string => effectText[effect].toLowerCase();

function wireFields(plan: Plan, { from, to, effect, label }: Pick<Wire, "from" | "to" | "effect" | "label">): WireFields {
  let before = effect;
  const words = field({ label: "Words on the map", value: label, placeholder: "Such as: hatch into", hint: "Leave empty to use the choice above." });
  const choice = selectField<Effect>({
    label: `What does ${systemName(plan, from)} do to ${systemName(plan, to)}?`, value: effect,
    options: (Object.keys(effectText) as Effect[]).map((value) => ({ value, label: effectText[value] })),
    onChange: (next) => {
      // Words that only repeat the old choice would contradict the new one.
      if (words.value() === usual(before)) words.input.value = usual(next);
      before = next;
    },
  });
  return { elements: [choice.element, words.element], effect: choice.value, label: () => words.value() || usual(choice.value()) };
}

/** Resolves to true once the two are connected. */
export async function askToConnect(ctx: PanelContext, from: Id, to: Id): Promise<boolean> {
  const { plan } = ctx.state();
  if (!plan) return false;
  const wire = wireFields(plan, { from, to, effect: "gives", label: "" });
  return dialog({
    title: `Connect ${systemName(plan, from)} to ${systemName(plan, to)}`, content: wire.elements, confirm: "Connect them",
    run: () => ctx.act({ do: "edit", changes: [
      { type: "add_wire", id: newWireId(ctx.state().plan ?? plan, from, to), from, to, effect: wire.effect(), label: wire.label() },
    ] }),
  });
}

/** Resolves to true once it is saved, or when nothing was changed. */
export async function askToEditWire(ctx: PanelContext, old: Wire): Promise<boolean> {
  const { plan } = ctx.state();
  if (!plan) return false;
  const wire = wireFields(plan, old);
  const detail = field({ label: "Explanation", value: old.detail ?? "", multiline: true });
  return dialog({
    title: "Edit this connection", content: [wire.elements, detail.element], confirm: "Save",
    run: () => {
      const effect = wire.effect(), label = wire.label(), text = detail.value();
      // Only what was changed, so it can't undo an edit that arrived while this was open.
      const changed = {
        ...(effect === old.effect ? {} : { effect }), ...(label === old.label ? {} : { label }), ...(text === (old.detail ?? "") ? {} : { detail: text }),
      };
      return Object.keys(changed).length === 0 || ctx.act({ do: "edit", changes: [{ type: "edit_wire", wire: old.id, ...changed }] });
    },
  });
}
