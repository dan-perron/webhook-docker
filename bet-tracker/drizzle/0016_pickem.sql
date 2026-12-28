ALTER TABLE `bets` ADD `actual_payout_cents` integer;--> statement-breakpoint
ALTER TABLE `legs` ADD `pregame_p` real;--> statement-breakpoint
ALTER TABLE `legs` ADD `multiplier` real;--> statement-breakpoint
ALTER TABLE `legs` ADD `gimme` integer;