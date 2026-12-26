CREATE TABLE `subscription_states` (
	`subscription_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`plan` text NOT NULL,
	`allows_jobs` integer NOT NULL,
	`period_end` integer,
	`last_event_created` integer NOT NULL,
	`last_event_id` text NOT NULL,
	`status` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `subscription_states_user_idx` ON `subscription_states` (`user_id`);