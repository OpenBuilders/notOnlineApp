-- Existing published lots use a standalone text message. New single-media lots can keep the
-- auction text and Bid button in the media caption instead.
ALTER TABLE `auctions`
    ADD COLUMN `control_message_format` ENUM('text', 'caption') NOT NULL DEFAULT 'text' AFTER `control_message_id`;
