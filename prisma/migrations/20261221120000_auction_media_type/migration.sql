-- Keep existing image rows as photos while allowing MP4 videos in the same ordered album.
ALTER TABLE `auction_images`
    ADD COLUMN `media_type` ENUM('photo', 'video') NOT NULL DEFAULT 'photo' AFTER `position`;
