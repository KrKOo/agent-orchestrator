CREATE TABLE `model_guidance` (
	`owner_key` text PRIMARY KEY NOT NULL,
	`guidance` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `model_guidance_legacy` (
	`owner_key` text NOT NULL,
	`profile_id` text NOT NULL,
	`guidance` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`owner_key`, `profile_id`)
);
