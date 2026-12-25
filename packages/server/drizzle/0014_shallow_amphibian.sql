CREATE TABLE `assistant_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`tool` text NOT NULL,
	`args` text NOT NULL,
	`summary` text NOT NULL,
	`basis` text,
	`status` text NOT NULL,
	`result` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`decided_at` integer,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `assistant_actions_conversation_idx` ON `assistant_actions` (`conversation_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `assistant_actions_status_idx` ON `assistant_actions` (`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `assistant_conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`model` text,
	`inbox_acked_seq` integer DEFAULT 0 NOT NULL,
	`stopped_seq` integer DEFAULT 0 NOT NULL,
	`sent_stop` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE INDEX `assistant_conversations_user_idx` ON `assistant_conversations` (`user_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_conversations_open_idx` ON `assistant_conversations` (quote("user_id")) WHERE "assistant_conversations"."ended_at" is null;--> statement-breakpoint
CREATE TABLE `assistant_messages` (
	`conversation_id` text NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`text` text NOT NULL,
	`ts` integer NOT NULL,
	`channel` text,
	`page` text,
	`stopped` integer DEFAULT false NOT NULL,
	`action_id` text,
	PRIMARY KEY(`conversation_id`, `seq`)
);
--> statement-breakpoint
ALTER TABLE `runs` ADD `conversation_id` text;--> statement-breakpoint
CREATE INDEX `runs_conversation_idx` ON `runs` (`conversation_id`,`created_at`);