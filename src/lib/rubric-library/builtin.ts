/**
 * The built-in component library: plain data in builtin-components.json, so
 * it can be read, edited and shared without touching code. Seeded from the
 * criteria in scripts/seed-rubrics.mjs, plus a few components that carry
 * `{{Label|fallback}}` parameters (see src/lib/rubric/components.ts).
 *
 * Starter rubrics are one per tag: picking "Modeling" adds every component
 * tagged Modeling. Keeping presets as tags means a new component shows up in
 * its preset without a second list to keep in sync.
 */
import data from "./builtin-components.json";
import type { RubricComponent } from "@/lib/rubric/components";

interface BuiltinEntry {
  key: string;
  name: string;
  description: string;
  tags: string[];
  levels: string[];
}

export const BUILTIN_COMPONENTS: RubricComponent[] = (data as BuiltinEntry[]).map((e) => ({
  id: `builtin:${e.key}`,
  source: "builtin",
  name: e.name,
  description: e.description,
  tags: e.tags,
  levels: e.levels as [string, string, string, string],
}));

export interface StarterRubric {
  tag: string;
  componentIds: string[];
}

/** One starter per tag that has at least three components. */
export const STARTER_RUBRICS: StarterRubric[] = (() => {
  const byTag = new Map<string, string[]>();
  for (const c of BUILTIN_COMPONENTS) {
    for (const t of c.tags) byTag.set(t, [...(byTag.get(t) ?? []), c.id]);
  }
  return [...byTag.entries()]
    .filter(([, ids]) => ids.length >= 3)
    .map(([tag, componentIds]) => ({ tag, componentIds }));
})();
