# Auction bot

Telegram bot that runs live auctions in a group. An admin creates a lot in a private chat with the bot (`/new`), the bot posts it to the group, members bid with an inline button, and the bot closes the auction at the deadline and announces the winner.

Stack: Node.js 24 · NestJS 12 · grammY · Prisma 7 · MySQL 8.4 · Docker Compose.

> **Status:** MVP complete: wizard, publishing, bidding, live countdown, closing, and a refundable Telegram Stars deposit. Payment for the lot itself is out of scope.

## Testing it locally, end to end

1. Do the **Quick start** and **Telegram setup** below. You need a bot token, your user id in `ADMIN_IDS`, a test group with the bot as an admin, and its `GROUP_CHAT_ID`.
2. `npm run start:dev`, then open a private chat with the bot and send `/start`. You should see the admin commands.
3. `/new` → walk through the wizard. For a quick test, use a duration of `5m` → *Publish now*. The lot appears in the group within a second or two.
4. From a **second Telegram account** that is a member of the group, send `/join` to the bot and pay the deposit (set `DEPOSIT_STARS=1` for testing; these are real Stars). Bid from it. Then deposit and bid from your admin account to outbid it; the second account gets an "outbid" DM.
5. Watch the countdown: the lot post updates every minute, every 10s in the last minute, and every 5s in the last 15s. A bid in the last 2 minutes extends the end time.
6. At the end:
   - the post changes to **Sold for $X** with no button
   - the bot replies in the group
   - the winner gets a DM
   - you get a summary with the winner and runner-ups

Things to try: press Bid twice quickly, press an old button after someone outbid you (→ "Price moved"), press Bid as the current leader, bid from an account that's not in the group, `/cancel <id>` on a live lot, or restart the app while a lot is live (the countdown resumes, and a lot that expired while the app was down gets closed).

## Publishing

Every 5 seconds the bot checks for `scheduled` lots whose `starts_at` has passed. That covers *Publish now* in the wizard, `/publish <id>`, and lots inserted directly into the database. A lot with one photo, MP4 video or GIF/Telegram animation is one Telegram post: its caption holds the lot text, price, leader, countdown and **Bid $X** button. Albums of 2+ photos/MP4 videos need a separate text message for those controls because Telegram can't attach buttons to an album; that text is the one that gets edited after bids, closing or cancellation.

- **Going live:** the lot becomes `live` and `ends_at` is set to the posting time plus the duration (an `ends_at` set in the database is kept). The admin who created the lot gets a DM with a link to the post; for lots inserted into the DB, all admins do.
- **No double posts:** a lot can't be posted twice, even if the app crashes or the lot is cancelled mid-post. If Telegram rejects a post (e.g. the bot isn't an admin in the group), the admins get one DM, and the bot keeps retrying with backoff.
- **Not published:** lots with no media, or whose `ends_at` has already passed, are cancelled and the admins are told why.
- **`/cancel` on a live lot:** its group post changes to “Auction cancelled” and the Bid button is removed.

## Quick start (local)

```bash
cp .env.example .env              # then fill in BOT_TOKEN, GROUP_CHAT_ID, ADMIN_IDS
docker compose up -d mysql        # MySQL on localhost:3307
npm install                       # also runs `prisma generate`
npm run db:migrate                # apply migrations
npm run start:dev                 # long polling, pretty logs
```

Or run everything in Docker: `docker compose up -d --build`. On start, the app container applies migrations itself (`DB_MIGRATIONS_RUN=true`).

## Telegram setup

1. **Create the bot.** In [@BotFather](https://t.me/BotFather), run `/newbot` and copy the token into `BOT_TOKEN`.
2. **Find your user id** for `ADMIN_IDS`: message [@userinfobot](https://t.me/userinfobot). Separate several admins with commas.
3. **Add the bot to the group as an administrator.** Open the group → *Manage group* → *Administrators* → *Add admin* → pick the bot. Keep **Delete messages** on (it's in the defaults). Admin status lets the bot post, edit its own messages and check membership (`getChatMember`) reliably. It also lets the bot delete "joined / left the group" messages, and see @mentions of itself. When nothing is live, it answers a mention with a short random reply ("not yet", "nothing live"…).
4. **Get `GROUP_CHAT_ID`:**
   - Stop the app if it's running. While the bot is polling, it consumes the updates you need to see.
   - Send any message in the group.
   - Open `https://api.telegram.org/bot<BOT_TOKEN>/getUpdates` and find `"chat":{"id":-100…` in the response. That negative number is `GROUP_CHAT_ID`.
   - If the result is empty, mention the bot (`@your_bot hi`). With BotFather's privacy mode on, the bot only sees mentions and commands.
5. **Let the bot see the group link** (private groups): keep the admin right *Invite users via link* on. The bot shows that link to people who want to deposit but aren't in the group yet.
6. **Open a private chat with the bot** and send `/start`. Admins see the admin commands. Every user who starts the bot can receive DMs (outbid and winner notices).

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `BOT_TOKEN` | ✅ | | Token from @BotFather |
| `GROUP_CHAT_ID` | ✅ | | Group or supergroup id (negative, `-100…`) |
| `ADMIN_IDS` | ✅ | | Comma-separated Telegram user ids allowed to use admin commands |
| `BOT_MODE` | | `polling` | `polling` for dev, `webhook` for production |
| `WEBHOOK_URL` | webhook | | Public HTTPS URL of `POST /telegram/webhook` |
| `WEBHOOK_SECRET` | webhook | | 16–256 chars `[A-Za-z0-9_-]`, e.g. `openssl rand -hex 32`; checked on every webhook call |
| `TELEGRAM_API_ROOT` | | `https://api.telegram.org` | Self-hosted Bot API server, if any |
| `DEPOSIT_STARS` | ✅ | | Price of the bidding deposit in Telegram Stars. Existing deposits keep their amount |
| `STARS_PURCHASE_URL` | | `https://split.tg/cultofnot` | Where the *Buy Stars ⭐* button leads |
| `SPACES_ACCESS_KEY_ID` / `SPACES_SECRET_ACCESS_KEY` | ✅ | | DigitalOcean Spaces access key used to copy Telegram photos and videos |
| `SPACES_REGION` / `SPACES_BUCKET` | ✅ | | Spaces region (for example `ams3`) and bucket name |
| `SPACES_CDN_BASE` | ✅ | | Public CDN base, e.g. `https://bucket.ams3.cdn.digitaloceanspaces.com` |
| `PORT` | | `3000` | HTTP port (`/health`, webhook) |
| `DB_HOST` / `DB_PORT` | | `localhost` / `3306` | MySQL; the compose MySQL is on host port **3307** |
| `DB_USER` / `DB_PASSWORD` / `DB_NAME` | ✅ | | MySQL credentials and database |
| `DB_SHADOW_NAME` | | `<DB_NAME>_shadow` | Scratch DB for `migrate dev` and drift checks (dev only) |
| `DB_MIGRATIONS_RUN` | | `true` | The container runs `prisma migrate deploy` before starting |
| `LOG_LEVEL` | | `info` | pino level |
| `LOG_PRETTY` | | `false` | Human-readable logs (dev) |

## Admin commands (private chat only)

| Command | |
|---|---|
| `/new` | Step-by-step wizard: 1–5 photos and MP4 videos (mixed albums allowed), or one GIF/Telegram animation → lot text (title + description in one formatted message; the first line names the lot) → starting price → bid step (default 5%) → duration (default 24h) → **preview** → *Publish now* / *Save draft* / *Cancel* |
| `/cancel` | While the wizard is open: stop it |
| `/cancel <id>` | Cancel a draft, scheduled or live lot (asks for confirmation) |
| `/publish <id>` | Publish a draft |
| `/list` | The 20 most recent lots |
| `/sold <lot id>` | The sale of a closed lot is completed: it no longer blocks withdrawals |
| `/deposits` | Deposits and Stars by status, current leads, failed refunds and unmatched payments |
| `/deposits <user>` | One user's deposit history, by Telegram ID, @username or t.me link |
| `/refund <deposit id>` | Refund an `unmatched` payment |
| `/refund_retry <deposit id>` | Try a failed refund again |
| `/forfeit <deposit id>` | Keep an active deposit because the winner never completed the purchase |

Deposit ids can be shortened to their first 8 characters.

Photos, MP4 videos and GIF/Telegram animations uploaded through the wizard are first accepted by Telegram, then copied to DigitalOcean Spaces before the lot is saved. The public CDN URLs are stored in `auction_images.source_url`; `auction_images.media_type` tells clients whether each item is a photo, video or animation. A failed copy is reported to the admin in Telegram and leaves no lot behind. Lots can also be inserted straight into the database with `status = 'scheduled'`, `starts_at`, an `auction_images.source_url`, and `media_type = 'video'` or `'animation'`. An animation must be the only item in its lot. Existing rows default to `photo` and remain supported for backwards compatibility.

## Deposit

Users pay a one-time deposit in Telegram Stars before they can bid. It's only a refundable guarantee: it isn't part of the lot's price and pays for nothing.

- **Paying:** `/join`, the *Join to bid* button under a lot, or pressing Bid without a deposit. Only group members get an invoice. Unpaid deposits expire after 24 hours.
- **Bidding:** needs an `active` deposit, checked inside the bid transaction. A deposit backs one lead at a time, so a user can lead only one live auction.
- **Winning:** the winner's deposit stays active. They can keep bidding with it. If they never pay, an admin can `/forfeit` it.
- **Selling:** an auction with a winner is finished only when an admin sends `/sold <lot id>` (status `closed` → `sold`). Until then nobody can withdraw. If the winner doesn't pay, `/forfeit` their deposit first, then use `/sold` once the lot is settled another way, so that the others can withdraw.
- **Withdrawing:** `/withdraw` refunds a paid deposit when **every auction is finished**: none is live, and none with a winner is waiting for `/sold`. Lots without bids are finished once they close. A failing refund is tried 3 times, then the admins are told.
- **Unmatched payments:** if Stars arrive for an invoice that had expired or was already paid, nothing is refunded automatically. The payment is stored as `unmatched` and the admins get a `/refund` command for it.
- **App Store / Google Play refunds:** Telegram takes the Stars back from the bot, and the deposit becomes `revoked` at once.
  - The user can't bid until they deposit again, and their earlier bids no longer count.
  - If they were leading, the best remaining bidder leads again at their own price (or the lot returns to its start price). The group is told, and at least 2 minutes are left to bid.
  - The admins get a message.
- **Missed messages:** every 5 minutes, and after a restart, the bot also reads its Stars transaction list, so a payment or refund isn't lost if its message never arrived.

```
pending ──► active ──► forfeited
   │           │
   ▼           ▼
expired   refund_pending ──► refunded
             ▲      │            ▲
             │      ▼            │
           refund_failed ────────┘

unmatched ──► refund_pending
active, forfeited, unmatched ──► revoked
```

Every status change goes through `DepositService` and is logged in `deposit_events`. User commands: `/join`, `/withdraw`, `/paysupport`, `/terms`.

## Bidding

- **Who can bid:** the button is checked against `getChatMember(GROUP_CHAT_ID)`. Only `member`, `administrator` and `creator` can bid. A leader who leaves the group afterwards still wins.
- **Stale prices:** the button carries the price the bidder saw. If the price moved meanwhile, the bid is rejected with "Price moved to $Y, try again", so nobody bids an amount they didn't see.
- **Concurrency:**
  - Each bid runs in one transaction that locks the auction row (`SELECT … FOR UPDATE`).
  - `UNIQUE(auction_id, round, amount_usd)` is a second guarantee.
  - Simultaneous presses → exactly one bid per price level. The integration tests check this with 10 concurrent bidders.
- **Self-outbidding:** the current leader can't outbid themselves.
- **Anti-sniping:** a bid with less than 2 minutes left moves `ends_at` to now + 2 minutes.
- **Outbid DM:** the previous leader gets one with a *Go to group* button, if they have `/start`ed the bot. A 403 marks them as not reachable.

## Countdown, edits & closing

- **Edits:**
  - Every edit of a lot post (bids, countdown, closing) goes through one queue per group: at most 18 edits a minute, only the newest state of each lot is sent, closing > bid > countdown, and Telegram's 429 `retry_after` is respected.
  - "Message is not modified" errors are ignored.
- **Closing:**
  - At `ends_at` the lot is locked and re-checked (a last-second bid may have extended it), then closed.
  - The lot post shows the winner and final price; the Bid button is removed, and the bot replies in the group.
  - The winner gets a DM saying an admin will contact them.
  - The admin gets a summary with the winner's and runner-ups' Telegram ids, for your manual fallback if the winner doesn't pay.
- **Restarts:** all timing comes from `ends_at` in the database. After a restart the countdowns resume, and lots that expired while the app was down are closed on the first tick. Result announcements are retried until they go through.

## Pricing rules

- **Next bid:** `round_tidy(current × (1 + step%))`, always strictly above the current price. The first bid follows the same rule from the starting price ($100 at 5% → **$105**).
- **`round_tidy`** rounds **up** to a step that depends on the price: < $100 → $1, < $1,000 → $5, < $10,000 → $50, < $100,000 → $500, otherwise $1,000.

## Data model notes

- `users.id` is an internal auto-increment id; `telegram_id` is unique. Relations point at `users.id`, except `deposits.user_id`, which holds the Telegram id.
- **Bids are immutable:** database triggers reject `UPDATE` and `DELETE` on `bids`. If a winner doesn't pay, the admin falls back to the previous bidder by hand. The history is the bids for the auction, sorted by amount, descending.
- `UNIQUE(auction_id, round, amount_usd)` means only one bid can exist at each price level. `round` goes up only when a refunded leader is removed and the price drops back.
- `deposits.active_key` and `users.username_lower` are generated columns: never write them.
- Money is `DECIMAL(12,2)` in the database and whole cents in code. All times are UTC.

## Database & migrations

| Script | |
|---|---|
| `npm run db:migrate` | Apply pending migrations (`prisma migrate deploy`) |
| `npm run db:migrate:new -- --name x` | Create a migration from schema changes without applying it |
| `npm run db:drift` | Check that `prisma/schema.prisma` and the migrations agree |
| `npm run db:status` | Migration status |
| `npm run db:reset` | **Drops all data** and re-applies migrations. Dev databases only |

CHECK constraints and the bid triggers can't be expressed in a Prisma schema. They're written by hand at the end of the migration SQL. Creating triggers while MySQL's binary log is on needs `SUPER` or `log_bin_trust_function_creators=1`. The compose MySQL sets that flag; on a managed database (e.g. RDS), set it in the parameter group.

## Tests

```bash
npm test            # unit: round_tidy/next price, bid validation, anti-snipe, edit queue, parsing, rendering
npm run test:int    # integration: wizard, publishing, bidding (incl. concurrency), countdown, closing, deposits, refunds, restart
```

The integration tests drive the real handlers with simulated Telegram updates and record every Bot API call, so nothing reaches Telegram. They use the `auction_test` database, which is wiped before each test. The compose init script creates it on a fresh volume; it needs migrating once with `DB_NAME=auction_test npm run db:migrate`.

## Known limitations (MVP)

- **Wizard progress is in memory:** an admin halfway through `/new` when the app restarts has to start again.
- **Updates are processed one at a time** (grammY's default long polling). That's fine for a group auction. For very busy groups, switch to `@grammyjs/runner` or webhooks with concurrency.
- **Single instance only:** the scheduler and edit queue assume one app instance. Run one replica.
