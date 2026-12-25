-- closed = bidding is over, sold = an admin confirmed the sale (/sold). Deposits can't be withdrawn in between.
-- winner_deposit_id is null on lots from before deposits, so old closed lots don't block withdrawals.
ALTER TABLE `auctions`
    MODIFY COLUMN `status` ENUM('draft', 'scheduled', 'live', 'closed', 'cancelled', 'sold') NOT NULL DEFAULT 'draft',
    ADD COLUMN `winner_deposit_id` CHAR(36) NULL,
    ADD COLUMN `sold_at` DATETIME(3) NULL,
    ADD INDEX `ix_auctions_winner_deposit`(`winner_deposit_id`),
    ADD CONSTRAINT `fk_auctions_winner_deposit` FOREIGN KEY (`winner_deposit_id`) REFERENCES `deposits`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;
