CREATE TABLE `promo_bets` (
	`promo_id` integer NOT NULL,
	`bet_id` integer NOT NULL,
	PRIMARY KEY(`promo_id`, `bet_id`),
	FOREIGN KEY (`promo_id`) REFERENCES `promos`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bet_id`) REFERENCES `bets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `promo_bets_bet_idx` ON `promo_bets` (`bet_id`);--> statement-breakpoint
CREATE TABLE `promos` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`book` text NOT NULL,
	`name` text NOT NULL,
	`external_id` text,
	`kind` text NOT NULL,
	`boost_pct` real,
	`bonus_amount_cents` integer,
	`bet_type` text DEFAULT 'any' NOT NULL,
	`min_legs` integer,
	`sport` text,
	`event_scope` text,
	`min_odds` integer,
	`max_odds` integer,
	`max_stake_cents` integer,
	`fee_cents` integer,
	`expires_at` text,
	`expiry_note` text,
	`status` text DEFAULT 'open' NOT NULL,
	`terms` text,
	`notes` text,
	`resolved_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `promos_status_idx` ON `promos` (`status`);--> statement-breakpoint
CREATE INDEX `promos_expires_idx` ON `promos` (`expires_at`);