CREATE TABLE `weekly_sync_receipts` (
	`plan_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`draft_id` text NOT NULL,
	`state` text NOT NULL,
	`checked_at` text NOT NULL,
	PRIMARY KEY(`plan_id`, `resource_id`)
);
