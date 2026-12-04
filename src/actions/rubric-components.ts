"use server";

import { db } from "@/db";
import { rubricComponents, rubricCriteria, rubricLevels, rubrics } from "@/db/schema";
import { asc, eq, sql } from "drizzle-orm";
import { requireCapability } from "@/lib/auth/require";
import { BUILTIN_COMPONENTS } from "@/lib/rubric-library/builtin";
import { mergeComponents, type RubricComponent } from "@/lib/rubric/components";

type Levels = [string, string, string, string];

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

async function savedComponents(): Promise<RubricComponent[]> {
  const rows = await db.select().from(rubricComponents).orderBy(asc(rubricComponents.name));
  return rows.map((r) => ({
    id: `saved:${r.id}`,
    source: "saved",
    name: r.name,
    description: r.description ?? "",
    tags: parseJson<string[]>(r.tags, []),
    levels: parseJson<Levels>(r.levels, ["", "", "", ""]),
  }));
}

/**
 * Every live criterion in every existing rubric, as a component tagged with
 * its rubric's name. Read on each call rather than copied into the library,
 * so a rubric written last week is already something to build from.
 */
async function harvestedComponents(): Promise<RubricComponent[]> {
  const rows = await db
    .select({
      criterionId: rubricCriteria.id,
      name: rubricCriteria.name,
      description: rubricCriteria.description,
      share: rubricCriteria.weight,
      rubricName: rubrics.name,
      level: rubricLevels.level,
      levelDescription: rubricLevels.description,
    })
    .from(rubricCriteria)
    .innerJoin(rubrics, eq(rubrics.id, rubricCriteria.rubricId))
    .innerJoin(rubricLevels, eq(rubricLevels.criteriaId, rubricCriteria.id))
    .where(eq(rubricCriteria.archived, 0))
    .orderBy(asc(rubrics.name), asc(rubricCriteria.sortOrder), asc(rubricLevels.level));

  const byId = new Map<number, RubricComponent>();
  for (const r of rows) {
    let c = byId.get(r.criterionId);
    if (!c) {
      c = {
        id: `rubric:${r.criterionId}`,
        source: "rubric",
        name: r.name,
        description: r.description ?? "",
        tags: [r.rubricName],
        levels: ["", "", "", ""],
      };
      byId.set(r.criterionId, c);
    }
    if (r.level >= 0 && r.level <= 3) c.levels[r.level] = r.levelDescription;
  }
  // A legacy criterion with other than four levels can't be reused as is.
  return [...byId.values()].filter((c) => c.levels.every((l) => l.trim().length > 0));
}

/** Saved, then built-in, then harvested from existing rubrics; on a duplicate the earlier wins. */
export async function getComponentLibrary(): Promise<RubricComponent[]> {
  await requireCapability("course.view");
  const [saved, harvested] = await Promise.all([savedComponents(), harvestedComponents()]);
  return mergeComponents(saved, BUILTIN_COMPONENTS, harvested);
}

export interface SaveComponentInput {
  name: string;
  description?: string;
  tags?: string[];
  levels: Levels;
}

export type SaveComponentOutcome = { ok: true; id: number; updated: boolean } | { ok: false; message: string };

/**
 * Save a criterion to the library. A saved component with the same name
 * (ignoring case) is overwritten, so "save again after improving it" is the
 * way to update one. `{{Label|fallback}}` parameters are kept as written.
 */
export async function saveComponent(input: SaveComponentInput): Promise<SaveComponentOutcome> {
  const actor = await requireCapability("course.edit");
  const name = input.name.trim();
  if (name.length < 2) return { ok: false, message: "Give the criterion a name before saving it to the library." };
  if (input.levels.length !== 4 || input.levels.some((l) => l.trim().length < 10)) {
    return { ok: false, message: "Write all four level descriptions before saving it to the library." };
  }
  const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];
  const values = {
    name,
    description: input.description?.trim() || null,
    tags: JSON.stringify(tags),
    levels: JSON.stringify(input.levels.map((l) => l.trim())),
  };

  const [existing] = await db
    .select({ id: rubricComponents.id })
    .from(rubricComponents)
    .where(sql`lower(${rubricComponents.name}) = lower(${name})`);

  if (existing) {
    await db
      .update(rubricComponents)
      .set({ ...values, updatedAt: sql`(datetime('now'))` })
      .where(eq(rubricComponents.id, existing.id));
    return { ok: true, id: existing.id, updated: true };
  }
  const [row] = await db
    .insert(rubricComponents)
    .values({ ...values, createdBy: actor.id })
    .returning({ id: rubricComponents.id });
  return { ok: true, id: row.id, updated: false };
}

/** Remove a saved component. Rubrics built from it keep their own copy. */
export async function deleteComponent(id: number): Promise<{ ok: boolean }> {
  await requireCapability("course.edit");
  const result = await db.delete(rubricComponents).where(eq(rubricComponents.id, id));
  return { ok: result.changes > 0 };
}
