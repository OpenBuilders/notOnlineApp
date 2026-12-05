-- Drop lot columns nothing uses any more: properties and the details link (replaced by the lot text),
-- and the sticker/album leftovers from before a lot was a single photo post.
ALTER TABLE `auctions` DROP CHECK `chk_auctions_properties`;
ALTER TABLE `auctions`
  DROP COLUMN `properties`,
  DROP COLUMN `sticker_file_id`,
  DROP COLUMN `details_url`,
  DROP COLUMN `sticker_message_id`,
  DROP COLUMN `album_message_ids`;
