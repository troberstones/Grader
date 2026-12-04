-- Saved rubric components: reusable criteria with their four level
-- descriptions already written, which the rubric editor assembles rubrics
-- from (src/lib/rubric/components.ts). The built-in library is plain data
-- in src/lib/rubric-library/ and criteria in existing rubrics are read live,
-- so this table holds only what a professor saves to the library themself.
--
-- `levels` is a JSON array of four strings, lowest first; `tags` a JSON array
-- of strings. Nothing grades against these rows — adding a component copies
-- its wording into rubric_criteria/rubric_levels — so JSON columns are fine
-- and editing a component never changes an existing rubric or grade.
CREATE TABLE `rubric_components` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`tags` text NOT NULL DEFAULT '[]',
	`levels` text NOT NULL,
	`created_by` integer REFERENCES `users`(`id`) ON DELETE SET NULL,
	`created_at` text NOT NULL DEFAULT (datetime('now')),
	`updated_at` text NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rubric_components_name_idx` ON `rubric_components` (lower(`name`));
