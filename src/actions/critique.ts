"use server";

import { db } from "@/db";
import { students, courseEnrollments } from "@/db/schema";
import { eq } from "drizzle-orm";
import { requireCapability, AuthError } from "@/lib/auth/require";
import { assignmentResource } from "@/lib/auth/resource-lookup";
import { chat, modelStatus, InferenceUnavailable, type ModelStatus } from "@/lib/inference";
import { cleanDraft, feedbackPrompt, redactNames, type CritiqueLine } from "@/lib/feedback/critique-transcript";

/**
 * Local-model drafting for the transcript path of comment ingest — see
 * docs/critique-audio-grading.md, Phase 0. Nothing here writes to the
 * database: drafts go back to the dialog, the professor edits them, and
 * `importFeedback` saves them.
 */

async function authorize(assignmentId: number) {
  const resource = await assignmentResource(assignmentId);
  await requireCapability("grade.write", resource);
  return resource.kind === "assignment" ? resource.courseId : null;
}

export type CritiqueModelStatus = ModelStatus | { available: false; model: null; reason: "auth" };

/** Whether drafting can use a model, so the dialog can say so before anyone waits on it. */
export async function getCritiqueModelStatus(assignmentId: number): Promise<CritiqueModelStatus> {
  try {
    await authorize(assignmentId);
  } catch (err) {
    if (err instanceof AuthError) return { available: false, model: null, reason: "auth" };
    throw err;
  }
  return modelStatus();
}

export type DraftFeedbackResult =
  | { success: true; text: string; model: string }
  | { success: false; reason: "auth" | "unavailable" | "failed"; message?: string };

const MAX_LINES = 600;
const MAX_CHARS = 40_000;

/**
 * Drafts one student's feedback from their critique lines. Every name is
 * replaced with a placeholder before the text reaches the model (with the
 * roster read here, not trusted from the client), so the model never knows
 * whose work it's describing. An empty `text` means the model found no
 * feedback in the lines.
 */
export async function draftCritiqueFeedback(
  assignmentId: number,
  studentId: number,
  lines: CritiqueLine[],
): Promise<DraftFeedbackResult> {
  let courseId: number | null;
  try {
    courseId = await authorize(assignmentId);
  } catch (err) {
    if (err instanceof AuthError) return { success: false, reason: "auth" };
    throw err;
  }
  if (courseId === null) return { success: false, reason: "failed", message: "No such assignment." };

  const clean = (Array.isArray(lines) ? lines : [])
    .filter((l) => l && (l.role === "instructor" || l.role === "other") && typeof l.text === "string" && l.text.trim())
    .slice(0, MAX_LINES);
  if (clean.length === 0) return { success: true, text: "", model: "" };
  if (clean.reduce((n, l) => n + l.text.length, 0) > MAX_CHARS) {
    return { success: false, reason: "failed", message: "This critique is too long to draft in one go — split it into smaller spans." };
  }

  const roster = await db
    .select({ id: students.id, name: students.name, sortName: students.sortName, netId: students.netId })
    .from(courseEnrollments)
    .innerJoin(students, eq(courseEnrollments.studentId, students.id))
    .where(eq(courseEnrollments.courseId, courseId));
  if (!roster.some((r) => r.id === studentId)) return { success: false, reason: "failed", message: "That student isn't in this course." };

  const redacted = clean.map((l) => ({ role: l.role, text: redactNames(l.text, roster, studentId) }));
  try {
    const { text, model } = await chat(feedbackPrompt(redacted));
    return { success: true, text: cleanDraft(text), model };
  } catch (err) {
    if (err instanceof InferenceUnavailable) return { success: false, reason: "unavailable", message: err.message };
    return { success: false, reason: "failed", message: err instanceof Error ? err.message : String(err) };
  }
}
