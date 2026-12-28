CREATE TABLE `license_features` (
	`license_id` text NOT NULL,
	`feature` text NOT NULL,
	`enabled_at` text DEFAULT (datetime('now')) NOT NULL,
	`note` text,
	PRIMARY KEY(`license_id`, `feature`),
	FOREIGN KEY (`license_id`) REFERENCES `licenses`(`id`) ON UPDATE no action ON DELETE no action
);
