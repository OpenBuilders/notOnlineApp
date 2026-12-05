-- A lot is now one formatted text (title + description) as Telegram HTML.
-- Properties and the details link are no longer used; their columns are kept for existing lots.
ALTER TABLE `auctions` ADD COLUMN `description` TEXT NULL;
