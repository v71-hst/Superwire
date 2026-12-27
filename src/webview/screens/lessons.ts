// Lessons, and the way to take a wrong one out, for every screen that shows them.

import type { PanelContext } from "../../shared/protocol";
import type { Lesson } from "../../shared/types";
import { cell, dialog, el, iconButton, menu, toast, type MenuItem } from "../ui";
import { short } from "./markMenu";

/** What to do comes first. What went wrong explains it. */
export const lessonText = (lesson: Lesson): HTMLElement => cell(lesson.instead, `${lesson.failed} ${lesson.why}`, { plain: true });

export function lessonItem(ctx: PanelContext, lesson: Lesson): MenuItem {
  return {
    label: "Take out this lesson", detail: short(lesson.instead, 80), icon: "x",
    onPick: () => void dialog({
      title: "Take out this lesson?",
      text: "Do this when it is wrong or no longer true. Claude and Codex stop reading it.",
      content: el("div", { class: "card" }, lessonText(lesson)),
      confirm: "Take it out",
      run: () => ctx.act({ do: "archive", kind: "lessons", id: lesson.id }),
    }).then((done) => {
      if (!done) return;
      toast("The lesson is out of the plan");
      // The menu it was opened from is gone, so the keyboard starts at the top of the page again.
      if (document.activeElement === document.body) document.querySelector<HTMLElement>(".screens h1")?.focus({ preventScroll: true });
    }),
  };
}

/** Lessons under each other, each with its own menu. */
export function lessonList(ctx: PanelContext, lessons: Lesson[]): HTMLElement {
  return el("ul", { class: "stack" }, lessons.map((lesson) => {
    const more = iconButton("ellipsis", `More for "${short(lesson.instead)}"`, () => menu(more, [lessonItem(ctx, lesson)]), { key: `more for lesson ${lesson.id}` });
    return el("li", { class: "system-lesson" }, el("div", { class: "grow" }, lessonText(lesson)), more);
  }));
}
