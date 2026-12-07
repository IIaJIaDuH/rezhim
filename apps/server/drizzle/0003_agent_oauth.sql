CREATE TABLE `oauth_client` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`redirect_uris` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer
);
--> statement-breakpoint
CREATE TABLE `oauth_code` (
	`hash` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`family_id` text NOT NULL,
	`member_id` text NOT NULL,
	`client_id` text,
	`redirect_uri` text,
	`code_challenge` text,
	`device_id` text,
	`scope` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`member_id`) REFERENCES `member`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `oauth_code_member_idx` ON `oauth_code` (`member_id`,`kind`);--> statement-breakpoint
CREATE TABLE `oauth_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`family_id` text NOT NULL,
	`device_id` text NOT NULL,
	`client_id` text NOT NULL,
	`refresh_hash` text NOT NULL,
	`scope` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`device_id`) REFERENCES `device`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_grant_refresh_idx` ON `oauth_grant` (`refresh_hash`);--> statement-breakpoint
CREATE INDEX `oauth_grant_device_idx` ON `oauth_grant` (`device_id`);--> statement-breakpoint
ALTER TABLE `device` ADD `kind` text DEFAULT 'app' NOT NULL;