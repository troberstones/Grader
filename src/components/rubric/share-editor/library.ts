import { fillComponent, findParams, type RubricComponent } from "@/lib/rubric/components";
import type { DraftCriterion } from "./types";

/** A library component as a new row in the editor, parameters left at their fallbacks. */
export function componentToDraft(component: RubricComponent): DraftCriterion {
  const filled = fillComponent(component, {});
  const params = findParams([component.description, ...component.levels]);
  return {
    name: filled.name,
    description: filled.description,
    share: component.share ?? 1,
    levels: filled.levels,
    ...(params.length > 0
      ? { template: { description: component.description, levels: component.levels }, paramValues: {} }
      : {}),
  };
}

/** Re-fill a templated row after one of its parameter values changes. */
export function setParam(criterion: DraftCriterion, label: string, value: string): DraftCriterion {
  if (!criterion.template) return criterion;
  const paramValues = { ...criterion.paramValues, [label]: value };
  const filled = fillComponent({ name: criterion.name, ...criterion.template }, paramValues);
  return { ...criterion, paramValues, description: filled.description, levels: filled.levels };
}

/** What "Save to library" stores: the original wording, parameters intact, when there is one. */
export function draftToLibraryText(criterion: DraftCriterion): {
  description: string;
  levels: [string, string, string, string];
} {
  return criterion.template ?? { description: criterion.description, levels: criterion.levels };
}

export const SOURCE_LABEL: Record<RubricComponent["source"], string> = {
  builtin: "Built-in",
  saved: "Saved",
  rubric: "From rubric",
};
