-- A lot is now posted as one photo message (caption + buttons) with a photo carousel.
ALTER TABLE `auctions` ADD COLUMN `shown_image` TINYINT UNSIGNED NOT NULL DEFAULT 0;
