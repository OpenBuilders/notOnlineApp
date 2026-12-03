-- CreateTable
CREATE TABLE `users` (
    `id` INTEGER UNSIGNED NOT NULL AUTO_INCREMENT,
    `telegram_id` BIGINT NOT NULL,
    `username` VARCHAR(32) NULL,
    `first_name` VARCHAR(64) NOT NULL,
    `has_started_bot` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `uq_users_telegram_id`(`telegram_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `auctions` (
    `id` INTEGER UNSIGNED NOT NULL AUTO_INCREMENT,
    `status` ENUM('draft', 'scheduled', 'live', 'closed', 'cancelled') NOT NULL DEFAULT 'draft',
    `title` VARCHAR(128) NOT NULL,
    `properties` JSON NOT NULL,
    `sticker_file_id` VARCHAR(255) NULL,
    `details_url` VARCHAR(512) NULL,
    `start_price_usd` DECIMAL(12, 2) NOT NULL,
    `bid_step_pct` DECIMAL(5, 2) NOT NULL DEFAULT 5,
    `current_price_usd` DECIMAL(12, 2) NOT NULL,
    `leader_user_id` INTEGER UNSIGNED NULL,
    `bid_count` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    `duration_minutes` INTEGER UNSIGNED NOT NULL DEFAULT 1440,
    `starts_at` DATETIME(3) NULL,
    `ends_at` DATETIME(3) NULL,
    `extension_count` INTEGER UNSIGNED NOT NULL DEFAULT 0,
    `published_at` DATETIME(3) NULL,
    `closed_at` DATETIME(3) NULL,
    `chat_id` BIGINT NULL,
    `sticker_message_id` INTEGER NULL,
    `album_message_ids` JSON NULL,
    `control_message_id` INTEGER NULL,
    `result_message_id` INTEGER NULL,
    `created_by_user_id` INTEGER UNSIGNED NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ix_auctions_status_starts_at`(`status`, `starts_at`),
    INDEX `ix_auctions_status_ends_at`(`status`, `ends_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `auction_images` (
    `id` INTEGER UNSIGNED NOT NULL AUTO_INCREMENT,
    `auction_id` INTEGER UNSIGNED NOT NULL,
    `position` TINYINT UNSIGNED NOT NULL,
    `file_id` VARCHAR(255) NULL,
    `file_unique_id` VARCHAR(64) NULL,
    `source_url` VARCHAR(1024) NULL,

    UNIQUE INDEX `uq_auction_images_position`(`auction_id`, `position`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `bids` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `auction_id` INTEGER UNSIGNED NOT NULL,
    `user_id` INTEGER UNSIGNED NOT NULL,
    `bidder_username` VARCHAR(32) NULL,
    `bidder_first_name` VARCHAR(64) NOT NULL,
    `amount_usd` DECIMAL(12, 2) NOT NULL,
    `extended_ends_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ix_bids_user`(`user_id`),
    UNIQUE INDEX `uq_bids_auction_amount`(`auction_id`, `amount_usd`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `auctions` ADD CONSTRAINT `fk_auctions_leader` FOREIGN KEY (`leader_user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `auctions` ADD CONSTRAINT `fk_auctions_created_by` FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `auction_images` ADD CONSTRAINT `fk_auction_images_auction` FOREIGN KEY (`auction_id`) REFERENCES `auctions`(`id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `bids` ADD CONSTRAINT `fk_bids_auction` FOREIGN KEY (`auction_id`) REFERENCES `auctions`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `bids` ADD CONSTRAINT `fk_bids_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;


-- ---------------------------------------------------------------------------
-- Hand-written below: things Prisma schema can't express. Keep in sync with
-- prisma/schema.prisma comments.
-- ---------------------------------------------------------------------------

-- CheckConstraints
ALTER TABLE `auctions`
    ADD CONSTRAINT `chk_auctions_start_price`   CHECK (`start_price_usd` > 0),
    ADD CONSTRAINT `chk_auctions_current_price` CHECK (`current_price_usd` >= `start_price_usd`),
    ADD CONSTRAINT `chk_auctions_bid_step`      CHECK (`bid_step_pct` > 0 AND `bid_step_pct` <= 100),
    ADD CONSTRAINT `chk_auctions_properties`    CHECK (JSON_TYPE(`properties`) = 'ARRAY' AND JSON_LENGTH(`properties`) <= 4),
    ADD CONSTRAINT `chk_auctions_times`         CHECK (`ends_at` IS NULL OR `starts_at` IS NULL OR `ends_at` > `starts_at`),
    ADD CONSTRAINT `chk_auctions_scheduled`     CHECK (`status` NOT IN ('scheduled', 'live') OR `starts_at` IS NOT NULL);

ALTER TABLE `auction_images`
    ADD CONSTRAINT `chk_auction_images_position` CHECK (`position` < 5),
    ADD CONSTRAINT `chk_auction_images_source`   CHECK (`file_id` IS NOT NULL OR `source_url` IS NOT NULL);

-- Ordering between bids is enforced by the app (row lock + UNIQUE(auction_id, amount_usd));
-- the previous bid for any bid is simply the next-lower amount on the same auction.
ALTER TABLE `bids`
    ADD CONSTRAINT `chk_bids_amount` CHECK (`amount_usd` > 0);

-- Bids are an immutable ledger: if the winner doesn't pay, the admin falls back to the
-- previous bidder manually, so every bid must stay exactly as it was placed.
-- (Creating triggers with binlog on needs SUPER or log_bin_trust_function_creators=1.)
CREATE TRIGGER `trg_bids_immutable_update` BEFORE UPDATE ON `bids`
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'bids are immutable: UPDATE not allowed';

CREATE TRIGGER `trg_bids_immutable_delete` BEFORE DELETE ON `bids`
    FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'bids are immutable: DELETE not allowed';
