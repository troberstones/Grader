import { sqliteTable, text, integer, real, blob, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import type { Term } from "@/lib/terms";
import type { CourseRole } from "@/lib/auth/roles";

// ─── Courses ────────────────────────────────────────────

export const courses = sqliteTable("courses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  code: text("code").notNull(),
  section: text("section"),
  year: integer("year").notNull(),
  term: text("term").notNull().$type<Term>(), // see src/lib/terms.ts
  lmsCourseId: text("lms_course_id"),
  archived: integer("archived").notNull().default(0),
  // 'department': any active instructor/assistant can view and copy it.
  // 'private': only course_members can view it; excluded from copy-source browsing.
  visibility: text("visibility").notNull().default("department"), // 'private' | 'department'
  // Copy provenance. lineageId is a self-reference: the first course in a copy
  // family points at its own id, every copy points at the same value, so the
  // whole family is one query. copiedFromId is one hop back, for "copied from X".
  lineageId: integer("lineage_id"),
  copiedFromId: integer("copied_from_id"),
  // Anchor for rebasing assignment due dates when this course is copied — see
  // copyCourse() in src/actions/courses.ts.
  startDate: text("start_date"),
  // Days to keep critique audio after upload; null = until the course is
  // archived. See docs/critique-audio-grading.md "Privacy and policy".
  critiqueAudioRetentionDays: integer("critique_audio_retention_days").default(30),
  // Course words given to Whisper with the roster's first names.
  critiqueVocabulary: text("critique_vocabulary"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

// ─── Course Members ─────────────────────────────────────
// Per-course roles, closing COURSE_SCOPING_PENDING (src/lib/auth/roles.ts).
// A course always needs at least one 'owner' — enforced in
// src/actions/course-members.ts, not here.

export const courseMembers = sqliteTable("course_members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  courseId: integer("course_id").notNull().references(() => courses.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role").notNull().$type<CourseRole>(), // see src/lib/auth/roles.ts
  addedAt: text("added_at").notNull().default(sql`(datetime('now'))`),
  addedBy: integer("added_by").references(() => users.id),
}, (table) => [
  uniqueIndex("course_members_unique_idx").on(table.courseId, table.userId),
  index("course_members_user_idx").on(table.userId),
]);

// ─── Students ───────────────────────────────────────────

export const students = sqliteTable("students", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  lmsStudentId: text("lms_student_id"),
  netId: text("net_id"),
  name: text("name").notNull(),
  sortName: text("sort_name").notNull(),
  email: text("email"),
  // Nullable link to a login account. Unpopulated until student login exists
  // (see docs/student-accounts-plan.md) — exists now so that becomes a
  // population step later, not an identity merge.
  userId: integer("user_id").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("students_net_id_idx").on(table.netId),
]);

// ─── Course Enrollments ─────────────────────────────────

export const courseEnrollments = sqliteTable("course_enrollments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  courseId: integer("course_id").notNull().references(() => courses.id),
  studentId: integer("student_id").notNull().references(() => students.id),
  enrolledAt: text("enrolled_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("enrollment_unique_idx").on(table.courseId, table.studentId),
]);

// ─── Rubrics ────────────────────────────────────────────

export const rubrics = sqliteTable("rubrics", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  description: text("description"),
  settings: text("settings"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

export const rubricCriteria = sqliteTable("rubric_criteria", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  rubricId: integer("rubric_id").notNull().references(() => rubrics.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  sortOrder: integer("sort_order").notNull(),
  // Read as "share" (relative importance) by the share-model engine
  // (src/lib/rubric/) — not renamed at the DB level because the legacy
  // editors (rubric-editor*.tsx) still read/write it as "weight".
  weight: real("weight").notNull().default(1.0),
  // Soft-delete for the share-model editor's update path: a criterion with
  // existing grade_entries can't be hard-deleted (FK), so it's archived
  // instead. Always 0 for rows never touched by that path.
  archived: integer("archived").notNull().default(0),
});

export const rubricLevels = sqliteTable("rubric_levels", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  criteriaId: integer("criteria_id").notNull().references(() => rubricCriteria.id, { onDelete: "cascade" }),
  level: integer("level").notNull(), // 0=lowest, 3=Professional
  label: text("label").notNull(),
  description: text("description").notNull(),
  // Nullable: share-model rubrics (src/lib/rubric/) store no points here —
  // they're computed from the criterion's share and the rubric's bandEdges.
  // v1/v2/v3 always write a real number.
  points: real("points"),
});

// Reusable criteria saved to the component library — see
// drizzle/0016_rubric_components.sql and src/lib/rubric/components.ts.
export const rubricComponents = sqliteTable("rubric_components", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  description: text("description"),
  tags: text("tags").notNull().default("[]"), // JSON string[]
  levels: text("levels").notNull(), // JSON [string, string, string, string], lowest first
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

// ─── Assignments ────────────────────────────────────────

export const assignments = sqliteTable("assignments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  courseId: integer("course_id").notNull().references(() => courses.id),
  rubricId: integer("rubric_id").references(() => rubrics.id),
  name: text("name").notNull(),
  description: text("description"),
  dueDate: text("due_date"),
  pointsPossible: real("points_possible").notNull(),
  submissionType: text("submission_type").notNull().default("image"), // 'image' | 'video' | 'any'
  lmsAssignmentId: text("lms_assignment_id"),
  lmsGradebookId: text("lms_gradebook_id"),
  lmsDiscussionUrl: text("lms_discussion_url"),
  // Preserved across course copy so a copied course's assignment order
  // matches the original.
  sortOrder: integer("sort_order").notNull().default(0),
  archived: integer("archived").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

// ─── Submissions ────────────────────────────────────────

export const submissions = sqliteTable("submissions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  assignmentId: integer("assignment_id").notNull().references(() => assignments.id),
  studentId: integer("student_id").notNull().references(() => students.id),
  filePath: text("file_path").notNull(),
  fileName: text("file_name").notNull(),
  fileType: text("file_type").notNull(),
  fileSize: integer("file_size"),
  mediaType: text("media_type").notNull(), // 'image' | 'video'
  thumbnailPath: text("thumbnail_path"),
  frameCount: integer("frame_count"),
  fps: real("fps"),
  duration: real("duration"),
  submittedAt: text("submitted_at").notNull().default(sql`(datetime('now'))`),
});

// ─── Grades ─────────────────────────────────────────────

export const grades = sqliteTable("grades", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  assignmentId: integer("assignment_id").notNull().references(() => assignments.id),
  studentId: integer("student_id").notNull().references(() => students.id),
  submissionId: integer("submission_id").references(() => submissions.id),
  totalScore: real("total_score"),
  feedback: text("feedback"),
  // 'missing' is not "graded zero": it records that nothing was submitted,
  // which is what makes the rubric's non-zero bottom band defensible.
  status: text("status").notNull().default("ungraded"), // 'ungraded' | 'in_progress' | 'graded' | 'missing'
  // The professor's own letter, set over whatever the rubric says (late work,
  // incomplete work, their call). While set, total_score is this letter's
  // points and status is 'graded' — see recomputeGrade. The rubric entries
  // are kept as they are, so removing the override restores the rubric grade.
  overrideLetter: text("override_letter"),
  overrideReason: text("override_reason"),
  gradedAt: text("graded_at"),
  exportedAt: text("exported_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("grade_unique_idx").on(table.assignmentId, table.studentId),
]);

export const gradeEntries = sqliteTable("grade_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  gradeId: integer("grade_id").notNull().references(() => grades.id, { onDelete: "cascade" }),
  criteriaId: integer("criteria_id").notNull().references(() => rubricCriteria.id),
  levelId: integer("level_id").references(() => rubricLevels.id),
  score: real("score"),
  comment: text("comment"),
  // Share-model only (src/lib/rubric/): -1|0|1, a third of the way toward
  // the neighbouring band. Null/unused for legacy (v1/v2/v3) entries.
  nudge: integer("nudge"),
}, (table) => [
  uniqueIndex("grade_entry_unique_idx").on(table.gradeId, table.criteriaId),
]);

// ─── Annotations ────────────────────────────────────────

export const annotations = sqliteTable("annotations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  submissionId: integer("submission_id").notNull().references(() => submissions.id, { onDelete: "cascade" }),
  gradeId: integer("grade_id").references(() => grades.id),
  frameNumber: integer("frame_number"), // NULL for images, specific frame for video
  annotationData: text("annotation_data").notNull(), // Fabric.js JSON
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

export const annotationHistory = sqliteTable("annotation_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  annotationId: integer("annotation_id").notNull().references(() => annotations.id, { onDelete: "cascade" }),
  annotationData: text("annotation_data").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

// ─── Art Review module ──────────────────────────────────────────────────
// Derivatives produced at ingest. Originals stay in `submissions`; these are
// the web-safe files the viewer actually opens (all-intra proxies, flattened
// PSD composites, layer rasters, posters).

export const reviewMedia = sqliteTable("review_media", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  submissionId: integer("submission_id").notNull().references(() => submissions.id, { onDelete: "cascade" }),
  variant: text("variant").notNull(), // 'proxy' | 'poster' | 'composite' | 'layer' | 'page'
  idx: integer("idx").notNull().default(0),
  path: text("path").notNull(),
  mime: text("mime").notNull(),
  kind: text("kind"), // 'video' | 'still' | 'layered' | 'pages'
  width: integer("width"),
  height: integer("height"),
  fps: real("fps"),
  frameCount: integer("frame_count"),
  duration: real("duration"),
  colorPrimaries: text("color_primaries"),
  colorTransfer: text("color_transfer"),
  status: text("status").notNull().default("ready"), // 'pending' | 'ready' | 'failed'
  warnings: text("warnings"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  index("review_media_submission_idx").on(table.submissionId, table.variant, table.idx),
]);

// Append-only stroke log with soft deletes.
//
// Not a replace-all blob per submission like `annotations`: two devices drawing
// on the same file must not clobber each other, a reconnecting device needs to
// fetch only what it missed (seq), and per-author undo needs the individual
// records. Soft delete keeps `seq` monotonic so the sync cursor stays valid.

export const reviewStrokes = sqliteTable("review_strokes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  itemId: text("item_id").notNull(),
  seq: integer("seq").notNull(),
  localId: text("local_id").notNull(),
  frameIn: integer("frame_in").notNull().default(0),
  frameOut: integer("frame_out").notNull().default(0),
  authorId: text("author_id").notNull(),
  data: blob("data", { mode: "buffer" }).notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  deletedAt: text("deleted_at"),
}, (table) => [
  index("review_strokes_item_frame_idx").on(table.itemId, table.frameIn),
  index("review_strokes_item_seq_idx").on(table.itemId, table.seq),
  // Makes an append idempotent: a retried POST cannot duplicate a stroke.
  uniqueIndex("review_strokes_local_idx").on(table.itemId, table.localId),
]);

// ─── Accounts ───────────────────────────────────────────────────────────
// See docs/accounts-and-courses.md. Three rules encoded here:
//
//   - `netId` exists from the start though nothing populates it yet, so that
//     CAS/SSO can eventually replace local passwords as a column update rather
//     than a merge of two identity systems.
//   - `passwordHash` is nullable: an invited user exists before they have a
//     password, which is what makes the admin list show pending invitations.
//   - Sessions are server-side rows, not JWTs, because disabling an account has
//     to log it out immediately.

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  email: text("email").notNull(),
  netId: text("net_id"),
  name: text("name").notNull(),
  passwordHash: text("password_hash"),
  globalRole: text("global_role").notNull().default("instructor"), // 'admin' | 'instructor' | 'assistant'
  status: text("status").notNull().default("invited"), // 'invited' | 'active' | 'disabled'
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  lastLoginAt: text("last_login_at"),
  // Remembered courses-page filter, so it follows the instructor across
  // machines instead of resetting every time they sign in somewhere new.
  defaultCourseYear: integer("default_course_year"),
  defaultCourseTerm: text("default_course_term"),
  // The course whose detail page the instructor last opened — scopes the
  // global Assignments nav item instead of it always listing everything.
  activeCourseId: integer("active_course_id"),
  // Admin-grantable, independent of any course membership: sees any
  // student's cross-course archive (src/actions/archive.ts). Deliberately
  // not implied by sharing a student with another instructor — teaching a
  // student in one course must not silently expose their record elsewhere.
  canViewArchive: integer("can_view_archive").notNull().default(0),
  // Login lockout — DB-backed rather than in-memory, same reasoning as
  // sessions being rows: this state has to survive a restart and be
  // authoritative. See src/lib/auth/lockout.ts.
  failedLoginAttempts: integer("failed_login_attempts").notNull().default(0),
  lockedUntil: text("locked_until"),
}, (table) => [
  uniqueIndex("users_email_idx").on(table.email),
  uniqueIndex("users_net_id_idx").on(table.netId),
]);

// Only the SHA-256 of the cookie value is stored, so read access to the
// database is not the same thing as the ability to forge a session.
export const sessions = sqliteTable("sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  tokenHash: text("token_hash").notNull(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  userAgent: text("user_agent"),
  ip: text("ip"),
  // Chosen at sign-in and fixed for the life of the session. Here rather than
  // in a cookie because the browser holding it must not be able to widen its
  // own permissions — same reasoning that makes sessions rows, not JWTs.
  mode: text("mode").$type<"grade" | "review">().notNull().default("grade"),
}, (table) => [
  uniqueIndex("sessions_token_idx").on(table.tokenHash),
  index("sessions_user_idx").on(table.userId),
]);

// Lets a student add a submission without signing in — there is no student
// login yet (see docs/student-accounts-plan.md). `studentId` null means a
// "shared" link: the assignment's whole roster gets one URL and the
// uploader picks their own name on the upload page, versus a per-student
// link that already knows who it's for. Multi-use until expiry/revocation,
// unlike `invites`, since a student may need to upload more than once.
export const uploadLinks = sqliteTable("upload_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  assignmentId: integer("assignment_id").notNull().references(() => assignments.id, { onDelete: "cascade" }),
  studentId: integer("student_id").references(() => students.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  createdBy: integer("created_by").references(() => users.id),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("upload_links_token_idx").on(table.tokenHash),
  index("upload_links_assignment_idx").on(table.assignmentId, table.studentId),
]);

// Single-use invitation tokens. Account creation is invite-only: no self
// signup, and no administrator ever knows another person's password.
export const invites = sqliteTable("invites", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  invitedBy: integer("invited_by").references(() => users.id),
  expiresAt: text("expires_at").notNull(),
  acceptedAt: text("accepted_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("invites_token_idx").on(table.tokenHash),
  index("invites_user_idx").on(table.userId),
]);

// Who did what to grades and accounts/courses/rubrics. Append-only — no
// update or delete path anywhere in the app. Best-effort: a write failure
// here (see src/lib/audit.ts) never blocks the action it's recording.
export const auditLog = sqliteTable("audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // No onDelete cascade: accounts are disabled, never hard-deleted, but even
  // if that changes later, audit history must outlive the account it names.
  actorId: integer("actor_id").references(() => users.id),
  // Denormalized: users.email can change (updateOwnProfile), and an audit
  // row should show what was true at the time, not what's true today.
  actorEmail: text("actor_email").notNull(),
  action: text("action").notNull(), // e.g. 'grade.save', 'user.role_change'
  targetType: text("target_type"), // 'grade' | 'user' | 'course' | 'rubric' | null
  targetId: integer("target_id"),
  detail: text("detail"), // JSON, free-form context
  ip: text("ip"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  index("audit_log_actor_idx").on(table.actorId),
  index("audit_log_target_idx").on(table.targetType, table.targetId),
  index("audit_log_created_idx").on(table.createdAt),
]);

// Per-user viewer preferences (fps, loop mode, flips) scoped to a context.
export const reviewPrefs = sqliteTable("review_prefs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  contextId: text("context_id").notNull(),
  data: text("data").notNull(),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("review_prefs_context_idx").on(table.contextId),
]);

// ─── Feedback to students ───────────────────────────────────────────────
// See src/actions/feedback.ts. One row per attempt to email one student their
// feedback, successful or not — the professor's record of what went out, to
// whom, and when.
//
// `gradeFingerprint` is the grade as it stood when this was sent (see
// src/lib/feedback/fingerprint.ts). Comparing it to the current grade is how
// "Graded" skips a student who already has their feedback, unless the grade
// has changed since.
//
// `testMode` rows were redirected to the sending instructor instead of the
// student (FEEDBACK_EMAIL_STUDENTS unset). They are kept apart from real sends
// in every query, so testing never makes a student look already emailed.
export const feedbackSends = sqliteTable("feedback_sends", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  assignmentId: integer("assignment_id").notNull().references(() => assignments.id, { onDelete: "cascade" }),
  studentId: integer("student_id").notNull().references(() => students.id, { onDelete: "cascade" }),
  sentBy: integer("sent_by").references(() => users.id),
  // The address actually handed to the mail transport — the student's, or the
  // instructor's own in test mode.
  recipient: text("recipient").notNull(),
  testMode: integer("test_mode").notNull().default(0),
  includeRubric: integer("include_rubric").notNull().default(0),
  includeAnnotations: integer("include_annotations").notNull().default(0),
  includeLink: integer("include_link").notNull().default(0),
  letterGrade: text("letter_grade"),
  frameCount: integer("frame_count").notNull().default(0),
  gradeFingerprint: text("grade_fingerprint"),
  status: text("status").notNull(), // 'sent' | 'failed'
  error: text("error"),
  sentAt: text("sent_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  index("feedback_sends_assignment_idx").on(table.assignmentId, table.studentId),
]);

// Read-only links to a student's own feedback — rubric, letter grade, and
// their work with annotations in the reviewer. Same token handling as
// `upload_links`: only the SHA-256 is stored, and reissuing revokes the old
// link. Expires at the end of the course's term (src/lib/terms.ts).
export const feedbackLinks = sqliteTable("feedback_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  assignmentId: integer("assignment_id").notNull().references(() => assignments.id, { onDelete: "cascade" }),
  studentId: integer("student_id").notNull().references(() => students.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  createdBy: integer("created_by").references(() => users.id),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  lastViewedAt: text("last_viewed_at"),
  viewCount: integer("view_count").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("feedback_links_token_idx").on(table.tokenHash),
  index("feedback_links_assignment_idx").on(table.assignmentId, table.studentId),
]);

// ─── Recorded critiques ─────────────────────────────────────────────────
// See docs/critique-audio-grading.md and src/lib/inference/queue.ts.

// A machine that runs transcription and model jobs, authenticated by a
// bearer token of which only the SHA-256 is kept (scripts/inference-worker.mjs
// issues and revokes them).
export const inferenceWorkers = sqliteTable("inference_workers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull(),
  capabilities: text("capabilities"), // JSON, see WorkerCapabilities
  healthy: integer("healthy").notNull().default(0),
  healthDetail: text("health_detail"),
  lastSeenAt: text("last_seen_at"),
  revokedAt: text("revoked_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  uniqueIndex("inference_workers_token_idx").on(table.tokenHash),
  uniqueIndex("inference_workers_name_idx").on(table.name),
]);

export type CritiqueSessionStatus = "uploading" | "queued" | "transcribing" | "transcribed" | "failed";

// One uploaded critique recording. The deletion date is derived from
// createdAt and the retention settings (src/lib/inference/retention.ts),
// never stored.
export const critiqueSessions = sqliteTable("critique_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  assignmentId: integer("assignment_id").notNull().references(() => assignments.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  audioPath: text("audio_path"), // relative to the app directory
  audioSize: integer("audio_size"),
  audioSha256: text("audio_sha256"),
  duration: real("duration"),
  status: text("status").$type<CritiqueSessionStatus>().notNull().default("uploading"),
  error: text("error"),
  transcriber: text("transcriber"), // JSON: backend, model, device, version
  // 0: the course's retention applies. 1: audioRetentionDays does (null = until archived).
  audioRetentionOverride: integer("audio_retention_override").notNull().default(0),
  audioRetentionDays: integer("audio_retention_days"),
  audioPurgedAt: text("audio_purged_at"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  index("critique_sessions_assignment_idx").on(table.assignmentId),
]);

export const critiqueTranscripts = sqliteTable("critique_transcripts", {
  sessionId: integer("session_id").primaryKey().references(() => critiqueSessions.id, { onDelete: "cascade" }),
  data: text("data").notNull(), // AudioTranscriber JSON, with words
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
});

export type InferenceJobKind = "transcribe" | "chat";
export type InferenceJobStatus = "queued" | "leased" | "done" | "failed" | "cancelled";

export const inferenceJobs = sqliteTable("inference_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").$type<InferenceJobKind>().notNull(),
  requires: text("requires").notNull().default("{}"), // JSON, see JobRequirements
  payload: text("payload").notNull().default("{}"),
  status: text("status").$type<InferenceJobStatus>().notNull().default("queued"),
  critiqueSessionId: integer("critique_session_id").references(() => critiqueSessions.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").references(() => inferenceWorkers.id, { onDelete: "set null" }),
  leaseUntil: text("lease_until"),
  attempts: integer("attempts").notNull().default(0),
  progress: real("progress"),
  progressMessage: text("progress_message"),
  result: text("result"),
  error: text("error"),
  runtimeMs: integer("runtime_ms"),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => [
  index("inference_jobs_status_idx").on(table.status, table.id),
  index("inference_jobs_session_idx").on(table.critiqueSessionId),
]);
