-- `sendMediaGroup` can't include animations, so animations are saved as a distinct, single-item lot type.
ALTER TABLE `auction_images`
    MODIFY COLUMN `media_type` ENUM('photo', 'video', 'animation') NOT NULL DEFAULT 'photo';
