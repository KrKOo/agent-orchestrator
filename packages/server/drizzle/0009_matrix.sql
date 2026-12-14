CREATE TABLE `matrix_rooms` (
	`room_id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `matrix_rooms_task_idx` ON `matrix_rooms` (`task_id`);--> statement-breakpoint
CREATE TABLE `matrix_state` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);