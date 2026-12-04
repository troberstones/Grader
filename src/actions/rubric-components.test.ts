import { beforeEach, describe, expect, it } from "vitest";

import { db } from "@/db";
import { rubricComponents, rubricCriteria, rubricLevels, rubrics, users } from "@/db/schema";
import { createSession } from "@/lib/auth/session";
import { hashPassword } from "@/lib/auth/password";
import { deleteComponent, getComponentLibrary, saveComponent } from "@/actions/rubric-components";
import { BUILTIN_COMPONENTS } from "@/lib/rubric-library/builtin";

async function signIn(globalRole: "instructor" | "assistant" | "admin" = "instructor") {
  const passwordHash = await hashPassword("password123456");
  const [user] = await db
    .insert(users)
    .values({ name: "User", email: `user-${Date.now()}-${Math.random()}@example.test`, passwordHash, globalRole, status: "active" })
    .returning();
  await createSession(user.id, {});
  return user;
}

const LEVELS: [string, string, string, string] = [
  "Nothing on the turntable resembles the brief at all.",
  "Main forms are present but proportions drift badly.",
  "Forms read well, with one or two volumes slightly off.",
  "Every volume matches the reference from all angles.",
];

beforeEach(async () => {
  await db.delete(rubricComponents);
});

describe("component library", () => {
  it("lists the built-in components", async () => {
    await signIn();
    const lib = await getComponentLibrary();
    expect(lib.filter((c) => c.source === "builtin")).toHaveLength(BUILTIN_COMPONENTS.length);
  });

  it("saves a component, then overwrites it when saved again under the same name", async () => {
    await signIn();
    const first = await saveComponent({ name: "Silhouette", tags: ["Modeling", " Modeling "], levels: LEVELS });
    expect(first).toMatchObject({ ok: true, updated: false });

    const second = await saveComponent({ name: "silhouette", levels: [...LEVELS.slice(0, 3), "Reads instantly in black."] as typeof LEVELS });
    expect(second).toMatchObject({ ok: true, updated: true });

    const saved = (await getComponentLibrary()).filter((c) => c.source === "saved");
    expect(saved).toHaveLength(1);
    expect(saved[0].levels[3]).toBe("Reads instantly in black.");
    expect(saved[0].tags).toEqual([]);
  });

  it("refuses a component with a missing level", async () => {
    await signIn();
    const out = await saveComponent({ name: "Half done", levels: [...LEVELS.slice(0, 3), ""] as typeof LEVELS });
    expect(out.ok).toBe(false);
  });

  it("includes criteria from existing rubrics, tagged with the rubric's name", async () => {
    await signIn();
    const [rubric] = await db.insert(rubrics).values({ name: "Hard Surface" }).returning();
    const [criterion] = await db.insert(rubricCriteria).values({ rubricId: rubric.id, name: "Panel Lines", sortOrder: 0 }).returning();
    for (let level = 0; level < 4; level++) {
      await db.insert(rubricLevels).values({ criteriaId: criterion.id, level, label: `L${level}`, description: LEVELS[level], points: level });
    }
    const harvested = (await getComponentLibrary()).find((c) => c.id === `rubric:${criterion.id}`);
    expect(harvested).toMatchObject({ name: "Panel Lines", tags: ["Hard Surface"], levels: LEVELS });
  });

  it("deletes a saved component", async () => {
    await signIn();
    const out = await saveComponent({ name: "Temp", levels: LEVELS });
    if (!out.ok) throw new Error("save failed");
    expect(await deleteComponent(out.id)).toEqual({ ok: true });
    expect((await getComponentLibrary()).some((c) => c.id === `saved:${out.id}`)).toBe(false);
  });
});
