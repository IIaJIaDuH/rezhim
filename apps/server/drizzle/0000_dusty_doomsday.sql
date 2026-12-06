CREATE TABLE `auth_attempt` (
	`bucket_key` text PRIMARY KEY NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`first_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`locked_until` integer
);
--> statement-breakpoint
CREATE TABLE `change_log` (
	`seq` integer PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`entity_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`rev` integer NOT NULL,
	`op` text NOT NULL,
	`by_member` text NOT NULL,
	`client_updated_at` text NOT NULL,
	`server_ts` integer NOT NULL,
	`operation_id` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `change_log_family_seq_idx` ON `change_log` (`family_id`,`seq`);--> statement-breakpoint
CREATE TABLE `conflict` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_a` text NOT NULL,
	`entity_b` text NOT NULL,
	`pair_key` text NOT NULL,
	`kind` text NOT NULL,
	`delta_min` integer NOT NULL,
	`detected_at` integer NOT NULL,
	`seq` integer NOT NULL,
	`resolved_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conflict_pair_idx` ON `conflict` (`pair_key`);--> statement-breakpoint
CREATE INDEX `conflict_seq_idx` ON `conflict` (`seq`);--> statement-breakpoint
CREATE TABLE `device` (
	`id` text PRIMARY KEY NOT NULL,
	`member_id` text NOT NULL,
	`label` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`member_id`) REFERENCES `member`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `entity` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`type` text NOT NULL,
	`by_member` text NOT NULL,
	`rev` integer NOT NULL,
	`fields` text NOT NULL,
	`tz` text,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	`seq` integer NOT NULL,
	FOREIGN KEY (`family_id`) REFERENCES `family`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `entity_family_idx` ON `entity` (`family_id`,`type`);--> statement-breakpoint
CREATE INDEX `entity_seq_idx` ON `entity` (`seq`);--> statement-breakpoint
CREATE TABLE `family` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`bootstrapped_at` integer
);
--> statement-breakpoint
CREATE TABLE `invite` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`used_at` integer,
	`used_by_member_id` text,
	`created_by_device_id` text,
	FOREIGN KEY (`family_id`) REFERENCES `family`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `member` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`display_name` text NOT NULL,
	`role` text DEFAULT 'parent' NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`family_id`) REFERENCES `family`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `push_job` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`device_id` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`unique_key` text NOT NULL,
	`kind` text NOT NULL,
	`due_at` integer NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`sent_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`deferred_count` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`device_id`) REFERENCES `device`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_job_unique_idx` ON `push_job` (`unique_key`);--> statement-breakpoint
CREATE INDEX `push_job_due_idx` ON `push_job` (`status`,`due_at`);--> statement-breakpoint
CREATE INDEX `push_job_device_idx` ON `push_job` (`device_id`,`status`);--> statement-breakpoint
CREATE TABLE `push_sub` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`device_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`flags` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`last_sent_at` integer,
	`fail_count` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`revoked_at` integer,
	FOREIGN KEY (`device_id`) REFERENCES `device`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_sub_endpoint_idx` ON `push_sub` (`endpoint`);--> statement-breakpoint
CREATE INDEX `push_sub_device_idx` ON `push_sub` (`device_id`);--> statement-breakpoint
CREATE TABLE `sync_op` (
	`operation_id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`device_id` text NOT NULL,
	`entity_id` text NOT NULL,
	`seq` integer NOT NULL,
	`created_at` integer NOT NULL
);
