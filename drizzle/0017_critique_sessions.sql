-- Recorded critiques: audio upload, transcription by a pull-based worker, and
-- audio retention. Phase 1 of docs/critique-audio-grading.md.
--
-- How long a course keeps critique audio. NULL means "until the course is
-- archived" (there is no "keep forever": archiving always deletes it). Every
-- existing course gets the 30-day default, which only matters once someone
-- uploads a recording.
ALTER TABLE courses ADD COLUMN critique_audio_retention_days INTEGER DEFAULT 30;
--> statement-breakpoint
-- Course words Whisper tends to mishear ("subsurface", "Arnold", "Houdini"),
-- given to it as a prompt alongside the roster's first names.
ALTER TABLE courses ADD COLUMN critique_vocabulary TEXT;
--> statement-breakpoint
-- Machines that run transcription and model jobs. Only the SHA-256 of a
-- worker's token is stored, same as sessions. One row per machine, so a lost
-- laptop's token can be revoked without touching the VM's.
CREATE TABLE `inference_workers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`capabilities` text,
	`healthy` integer DEFAULT 0 NOT NULL,
	`health_detail` text,
	`last_seen_at` text,
	`revoked_at` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inference_workers_token_idx` ON `inference_workers` (`token_hash`);
--> statement-breakpoint
CREATE UNIQUE INDEX `inference_workers_name_idx` ON `inference_workers` (`name`);
--> statement-breakpoint
-- One uploaded critique recording. `audio_path` is relative to the app
-- directory and stays set after the file is deleted; `audio_purged_at` says
-- it's gone. Retention: with `audio_retention_override` 0 the course's
-- setting applies; with 1, `audio_retention_days` does (NULL = until the
-- course is archived). The deletion date is derived, never stored, so
-- changing either setting can't leave a stale date behind.
CREATE TABLE `critique_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`assignment_id` integer NOT NULL,
	`title` text NOT NULL,
	`audio_path` text,
	`audio_size` integer,
	`audio_sha256` text,
	`duration` real,
	`status` text DEFAULT 'uploading' NOT NULL,
	`error` text,
	`transcriber` text,
	`audio_retention_override` integer DEFAULT 0 NOT NULL,
	`audio_retention_days` integer,
	`audio_purged_at` text,
	`created_by` integer,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`assignment_id`) REFERENCES `assignments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `critique_sessions_assignment_idx` ON `critique_sessions` (`assignment_id`);
--> statement-breakpoint
-- The worker's transcript, in AudioTranscriber's JSON shape plus per-word
-- timings and speakers. Kept after the audio is deleted.
CREATE TABLE `critique_transcripts` (
	`session_id` integer PRIMARY KEY NOT NULL,
	`data` text NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `critique_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Work for the workers. A worker leases the oldest queued job its
-- capabilities can run (`requires` names the model, and for chat optionally
-- its digest); a lease that runs out without a result goes back in the queue.
CREATE TABLE `inference_jobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`requires` text DEFAULT '{}' NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`critique_session_id` integer,
	`worker_id` integer,
	`lease_until` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`progress` real,
	`progress_message` text,
	`result` text,
	`error` text,
	`runtime_ms` integer,
	`started_at` text,
	`finished_at` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`critique_session_id`) REFERENCES `critique_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`worker_id`) REFERENCES `inference_workers`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `inference_jobs_status_idx` ON `inference_jobs` (`status`, `id`);
--> statement-breakpoint
CREATE INDEX `inference_jobs_session_idx` ON `inference_jobs` (`critique_session_id`);
