ALTER TABLE `dub_jobs` ADD `batch_state` text;--> statement-breakpoint
ALTER TABLE `dub_jobs` ADD `batch_state_at` integer;--> statement-breakpoint
ALTER TABLE `dub_jobs` ADD `batch_job_id` text;--> statement-breakpoint
ALTER TABLE `dub_jobs` ADD `batch_task_id` text;--> statement-breakpoint
ALTER TABLE `dub_jobs` ADD `release_id` text;--> statement-breakpoint
ALTER TABLE `dub_jobs` ADD `subtitles_path` text;--> statement-breakpoint
CREATE INDEX `dub_jobs_batch_state_idx` ON `dub_jobs` (`batch_state`);--> statement-breakpoint
CREATE UNIQUE INDEX `dub_jobs_batch_job_id_idx` ON `dub_jobs` (`batch_job_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `dub_jobs_active_idx` ON `dub_jobs` (`user_id`,`input_media_path`,`source_language`,`target_language`) WHERE "dub_jobs"."batch_state" is not null and "dub_jobs"."status" in ('Queued', 'Running');--> statement-breakpoint
-- Jobs from before the integration were never run, and their uploads are not in S3
UPDATE `dub_jobs` SET `status` = 'Failed', `error_message` = 'This job was created before cloud dubbing was available. Please upload the file again.', `completed_at` = unixepoch() * 1000, `updated_at` = unixepoch() * 1000 WHERE `batch_state` IS NULL AND `status` IN ('Queued', 'Running');
