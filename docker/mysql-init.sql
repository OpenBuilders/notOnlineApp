-- Runs once, on first start of an empty MySQL volume.
-- Shadow DB for `prisma migrate dev` / drift checks (dev only).
CREATE DATABASE IF NOT EXISTS `auction_shadow` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON `auction_shadow`.* TO 'auction'@'%';
FLUSH PRIVILEGES;

-- Integration tests (npm run test:int) — wiped between tests.
CREATE DATABASE IF NOT EXISTS `auction_test` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON `auction_test`.* TO 'auction'@'%';
FLUSH PRIVILEGES;
