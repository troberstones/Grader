/**
 * Rubric components: reusable criteria, each with its four level descriptions
 * already written, that a rubric is assembled from. See the "Rubric Builder
 * Tool" design spec and src/lib/rubric-library/.
 *
 * Parameters live inside the text itself, as `{{Label|fallback}}`:
 *
 *   "Stays within {{Triangle budget|the assignment's budget}}."
 *
 * Filled in, that reads "Stays within 5,000 triangles."; left blank it reads
 * "Stays within the assignment's budget." — so a component with parameters is
 * still usable without them. `{{Label}}` with no fallback falls back to the
 * label in lower case. The same label used in several levels is one
 * parameter. No separate parameter schema exists to drift from the wording.
 *
 * Pure: no React, Next.js or database imports (see build-rubric-test.sh).
 */

export interface RubricComponent {
  /** Stable id: `builtin:<key>`, `saved:<row id>` or `rubric:<criterion id>`. */
  id: string;
  source: "builtin" | "saved" | "rubric";
  name: string;
  description: string;
  tags: string[];
  /** Index is the level, 0 = lowest, 3 = mastery — same as the engine. */
  levels: [string, string, string, string];
  /** Default share when added to a rubric. */
  share?: number;
}

export interface ComponentParam {
  label: string;
  fallback: string;
}

const TOKEN = /\{\{\s*([^{}|]+?)\s*(?:\|\s*([^{}]*?)\s*)?\}\}/g;

/** Every distinct parameter in a set of texts, in order of first appearance. */
export function findParams(texts: readonly string[]): ComponentParam[] {
  const seen = new Map<string, ComponentParam>();
  for (const text of texts) {
    for (const m of text.matchAll(TOKEN)) {
      const label = m[1];
      const key = label.toLowerCase();
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, { label, fallback: m[2] ?? "" });
      } else if (!existing.fallback && m[2]) {
        existing.fallback = m[2];
      }
    }
  }
  return [...seen.values()];
}

/**
 * Replace every `{{Label|fallback}}` with the value given for that label
 * (matched case-insensitively), or its fallback when the value is blank or
 * missing. Pass `{}` to resolve every token to its fallback.
 */
export function fillParams(text: string, values: Record<string, string>): string {
  const byKey = new Map(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  return text.replace(TOKEN, (_whole, label: string, fallback: string | undefined) => {
    const value = byKey.get(label.toLowerCase());
    if (value) return value;
    return fallback ?? label.toLowerCase();
  });
}

export function hasParams(text: string): boolean {
  return new RegExp(TOKEN.source).test(text);
}

/** A component's name, description and levels with its parameters filled in. */
export function fillComponent(
  component: Pick<RubricComponent, "name" | "description" | "levels">,
  values: Record<string, string>,
): { name: string; description: string; levels: [string, string, string, string] } {
  return {
    name: fillParams(component.name, values),
    description: fillParams(component.description, values),
    levels: component.levels.map((l) => fillParams(l, values)) as [string, string, string, string],
  };
}

function normalise(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Two components are the same if their name and top-level wording match. */
export function componentFingerprint(c: Pick<RubricComponent, "name" | "levels">): string {
  return `${normalise(c.name)}\u0000${normalise(c.levels[3] ?? "")}`;
}

/**
 * Merge component lists, earlier lists winning on duplicates. Used to fold
 * criteria harvested from existing rubrics in after the built-in and saved
 * ones, so a rubric seeded from the built-in library doesn't list each of
 * its criteria twice.
 */
export function mergeComponents(...lists: RubricComponent[][]): RubricComponent[] {
  const seen = new Set<string>();
  const out: RubricComponent[] = [];
  for (const list of lists) {
    for (const c of list) {
      const fp = componentFingerprint(c);
      if (seen.has(fp)) continue;
      seen.add(fp);
      out.push(c);
    }
  }
  return out;
}

/** Case-insensitive match on name, description, tags and level wording. */
export function searchComponents(
  components: RubricComponent[],
  query: string,
  tag?: string | null,
): RubricComponent[] {
  const words = normalise(query).split(" ").filter(Boolean);
  return components.filter((c) => {
    if (tag && !c.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) return false;
    if (words.length === 0) return true;
    const hay = normalise([c.name, c.description, ...c.tags, ...c.levels].join(" "));
    return words.every((w) => hay.includes(w));
  });
}

/** Distinct tags, sorted, case kept from first appearance. */
export function allTags(components: RubricComponent[]): string[] {
  const seen = new Map<string, string>();
  for (const c of components) for (const t of c.tags) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
