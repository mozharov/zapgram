ALTER TABLE `dm_transfers` ADD `fee_amount_sats` integer;
--> statement-breakpoint
ALTER TABLE `dm_transfers` ADD `fee_pay_attempted` integer DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE `dm_transfers` ADD `fee_pay_attempts` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `dm_transfers` ADD `fee_pay_claim_expires_at` integer;
