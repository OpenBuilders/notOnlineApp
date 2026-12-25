-- Refundable Telegram Stars deposit that lets a user bid. One per user, valid for all auctions until withdrawn.
CREATE TABLE `deposits` (
    `id` CHAR(36) NOT NULL,
    `user_id` BIGINT NOT NULL,
    `amount_stars` INTEGER NOT NULL,
    `status` ENUM('pending', 'active', 'refund_pending', 'refunded', 'refund_failed', 'forfeited', 'expired', 'unmatched', 'revoked') NOT NULL DEFAULT 'pending',
    `backing_auction_id` INTEGER UNSIGNED NULL,
    `telegram_payment_charge_id` VARCHAR(255) NULL,
    `provider_payment_charge_id` VARCHAR(255) NULL,
    `refund_attempts` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    `next_refund_at` DATETIME(3) NULL,
    `refund_error` TEXT NULL,
    `paid_at` DATETIME(3) NULL,
    `refunded_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    -- NULLs don't collide in a UNIQUE index, so this allows one pending-or-active deposit per user
    -- and any number of finished ones.
    `active_key` BIGINT GENERATED ALWAYS AS (IF(`status` IN ('pending', 'active'), `user_id`, NULL)) STORED,

    UNIQUE INDEX `uq_deposits_backing_auction`(`backing_auction_id`),
    UNIQUE INDEX `uq_deposits_telegram_charge`(`telegram_payment_charge_id`),
    UNIQUE INDEX `uq_deposits_active_key`(`active_key`),
    INDEX `ix_deposits_user`(`user_id`),
    INDEX `ix_deposits_status_created_at`(`status`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Audit log: one row per status change, written in the same transaction.
CREATE TABLE `deposit_events` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `deposit_id` CHAR(36) NOT NULL,
    `from_status` ENUM('pending', 'active', 'refund_pending', 'refunded', 'refund_failed', 'forfeited', 'expired', 'unmatched', 'revoked') NULL,
    `to_status` ENUM('pending', 'active', 'refund_pending', 'refunded', 'refund_failed', 'forfeited', 'expired', 'unmatched', 'revoked') NOT NULL,
    `reason` VARCHAR(255) NOT NULL,
    `actor` VARCHAR(32) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ix_deposit_events_deposit`(`deposit_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `deposits`
    ADD CONSTRAINT `fk_deposits_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`telegram_id`) ON DELETE RESTRICT ON UPDATE NO ACTION,
    ADD CONSTRAINT `fk_deposits_backing_auction` FOREIGN KEY (`backing_auction_id`) REFERENCES `auctions`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE `deposit_events`
    ADD CONSTRAINT `fk_deposit_events_deposit` FOREIGN KEY (`deposit_id`) REFERENCES `deposits`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- CheckConstraints
ALTER TABLE `deposits`
    ADD CONSTRAINT `chk_deposits_amount`  CHECK (`amount_stars` > 0),
    -- Only an active deposit can back a lead, so a withdrawn one never does.
    ADD CONSTRAINT `chk_deposits_backing` CHECK (`backing_auction_id` IS NULL OR `status` = 'active'),
    -- Every paid deposit can be refunded: it has a charge id.
    ADD CONSTRAINT `chk_deposits_paid`    CHECK (`status` IN ('pending', 'expired') OR (`telegram_payment_charge_id` IS NOT NULL AND `paid_at` IS NOT NULL));

-- Case-insensitive username lookup for /deposits.
ALTER TABLE `users`
    ADD COLUMN `username_lower` VARCHAR(32) GENERATED ALWAYS AS (LOWER(`username`)) STORED,
    ADD INDEX `ix_users_username_lower`(`username_lower`);

-- Each bid remembers the deposit that backed it: if the Stars are refunded by the app store, its bids
-- stop counting (without touching the immutable rows). The price then goes back down, so amounts can
-- repeat; `round` goes up each time to keep one bid per price level within a round.
ALTER TABLE `auctions` ADD COLUMN `bid_round` INTEGER UNSIGNED NOT NULL DEFAULT 0 AFTER `bid_count`;
ALTER TABLE `bids`
    ADD COLUMN `deposit_id` CHAR(36) NULL AFTER `user_id`,
    ADD COLUMN `round` INTEGER UNSIGNED NOT NULL DEFAULT 0 AFTER `amount_usd`,
    ADD INDEX `ix_bids_deposit`(`deposit_id`),
    ADD UNIQUE INDEX `uq_bids_auction_round_amount`(`auction_id`, `round`, `amount_usd`),
    DROP INDEX `uq_bids_auction_amount`;
ALTER TABLE `bids`
    ADD CONSTRAINT `fk_bids_deposit` FOREIGN KEY (`deposit_id`) REFERENCES `deposits`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;
