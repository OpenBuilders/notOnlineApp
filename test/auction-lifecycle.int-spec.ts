/* eslint-disable @typescript-eslint/no-explicit-any */
import { NewAuctionInput } from '../src/auctions/auctions.service';
import { ANTI_SNIPE_MS } from '../src/domain/bidding';
import { nextBidCents } from '../src/domain/pricing';
import { PrismaService } from '../src/prisma/prisma.service';
import type { Runtime } from '../src/runtime';
import { testPrisma, truncateAll } from './harness/db';
import { FakeTelegram } from './harness/fake-telegram';
import { ADMIN_ID, giveDeposit, GROUP, testRuntime } from './harness/runtime';

const MIN = 60_000;
const ALICE = 1001;
const BOB = 1002;
const CAROL = 1003; // never starts the bot → can't be DM'd

describe('auction lifecycle (integration: bidding, countdown, closing)', () => {
  let prisma: PrismaService;
  let tg: FakeTelegram;
  let rt: Runtime;
  let nowMs: number;
  const now = () => new Date(nowMs);

  beforeAll(async () => {
    prisma = testPrisma();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    await truncateAll(prisma);
    nowMs = Math.floor(Date.now() / 1000) * 1000;
    ({ tg, rt } = testRuntime(prisma, { now }));
  });
  afterEach(() => expect(tg.unansweredCallbacks()).toEqual([]));

  const alice = () => tg.user(ALICE, 'Alice', 'alice');
  const bob = () => tg.user(BOB, 'Bob', 'bob');
  const carol = () => tg.user(CAROL, 'Carol');

  /** A lot created by the admin via the wizard path and published to the group. */
  async function liveLot(over: Partial<NewAuctionInput> = {}) {
    await tg.user(ADMIN_ID, 'Ada', 'ada').text('/start');
    const admin = await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(ADMIN_ID) } });
    const lot = await rt.auctions.create(
      {
        title: 'Leica M3', descriptionHtml: '<b>Leica M3</b>', images: [{ sourceUrl: 'https://images.example/ph-1.jpg' }],
        startPriceCents: 100_00, bidStepPct: 5, durationMinutes: 60, createdByUserId: admin.id, ...over,
      },
      'publish',
      now(),
    );
    expect(await rt.publisher.runOnce()).toBe(1);
    const a = await rt.auctions.findById(lot.id);
    tg.take();
    return { id: lot.id, controlId: a!.controlMessageId!, endsAt: a!.endsAt! };
  }

  /** Every bidder here has a paid deposit; the deposit rules are tested in deposits.int-spec.ts. */
  let funded: Map<number, Promise<unknown>>;
  beforeEach(() => (funded = new Map()));
  const bid = async (u: ReturnType<typeof alice>, lot: { id: number; controlId: number }, expectedCents: number) => {
    if (!funded.has(u.id)) funded.set(u.id, giveDeposit(rt, u.id));
    await funded.get(u.id);
    return u.pressInGroup(GROUP, lot.controlId, `bid:${lot.id}:${expectedCents}`);
  };
  const lot = (id: number) => prisma.auction.findUniqueOrThrow({ where: { id }, include: { leader: true } });
  const groupEdits = () => tg.calls.filter((c) =>
    c.payload.chat_id === GROUP && (c.method === 'editMessageText' || c.method === 'editMessageCaption'),
  );
  const controlContent = (edit: { payload: { text?: string; caption?: string } }) => edit.payload.caption ?? edit.payload.text ?? '';
  const dmsTo = (id: number) => tg.callsTo('sendMessage', id);

  describe('bidding', () => {
    it('first bid at start price + step; control message shows the new leader and next price', async () => {
      const l = await liveLot();
      const ans = await bid(alice(), l, 105_00);
      expect(ans).toEqual({ callback_query_id: expect.any(String), text: '✅ Your bid of $105 is in — you’re the leader!' });

      const a = await lot(l.id);
      expect(a).toMatchObject({ bidCount: 1, leader: { telegramId: BigInt(ALICE), username: 'alice' } });
      expect(a.currentPriceUsd.toString()).toBe('105');
      const [b] = await prisma.bid.findMany();
      expect(b).toMatchObject({ auctionId: l.id, bidderUsername: 'alice', bidderFirstName: 'Alice', extendedEndsAt: null });
      expect(b.amountUsd.toString()).toBe('105');

      // Edit queued (not sent inline) and sent on the next drain
      expect(groupEdits()).toHaveLength(0);
      await rt.editQueue.processDue();
      const [edit] = groupEdits();
      expect(edit.payload.message_id).toBe(l.controlId);
      expect(controlContent(edit)).toContain('<tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Current bid: <b>$105</b> · 1 bid\n<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Leader: @alice\n');
      expect(edit.payload.reply_markup.inline_keyboard[0][0]).toEqual({ text: 'Bid $115', callback_data: `bid:${l.id}:11500` });
    });

    it('rejects a stale price ("Price moved") without placing a bid', async () => {
      const l = await liveLot();
      await bid(alice(), l, 105_00);
      const ans = await bid(bob(), l, 105_00); // Bob still saw "Bid $105"
      expect(ans).toMatchObject({ text: 'Price moved to $105, try again.', show_alert: true });
      expect(await prisma.bid.count()).toBe(1);
      expect((await lot(l.id)).leader!.telegramId).toBe(BigInt(ALICE));
    });

    it('the leader cannot outbid themselves', async () => {
      const l = await liveLot();
      await bid(alice(), l, 105_00);
      expect(await bid(alice(), l, 115_00)).toMatchObject({ text: 'You’re already the leader at $105.', show_alert: true });
      expect(await prisma.bid.count()).toBe(1);
    });

    it('posts a new-bid notice with a random GIF and a Bid button when the lead changes hands', async () => {
      const l = await liveLot();
      await bid(alice(), l, 105_00);
      expect(tg.callsTo('sendAnimation', GROUP)).toHaveLength(0); // first bid: nobody was outbid
      await bid(bob(), l, 115_00);
      const [notice] = tg.callsTo('sendAnimation', GROUP);
      expect(notice.payload.animation).toMatch(/^https:\/\/not\.ams3\.cdn\.digitaloceanspaces\.com\/auction\/bid\/([1-9]|1\d|2[0-6])\.gif$/);
      expect(notice.payload.caption).toBe('<b>$115</b>\n\nNew bid from @bob on Leica M3\n\n@alice, you’ve been outbid');
      expect(notice.payload).toMatchObject({
        parse_mode: 'HTML', disable_notification: true,
        reply_parameters: { message_id: l.controlId, allow_sending_without_reply: true },
      });
      expect(notice.payload.reply_markup.inline_keyboard[0][0]).toEqual({ text: 'Bid $125', callback_data: `bid:${l.id}:12500` });
    });

    it('DMs the outbid user (if they started the bot) with a link back to the group', async () => {
      const l = await liveLot();
      await alice().text('/start');
      await bid(alice(), l, 105_00);
      tg.take();
      await bid(bob(), l, 115_00);
      const [dm] = dmsTo(ALICE).filter((c) => /^You were outbid/.test(c.payload.text));
      expect(dm.payload.text).toBe('You were outbid on “Leica M3”, now <b>$115</b>.');
      expect(dm.payload.reply_markup.inline_keyboard[0][0]).toEqual({
        text: 'Go to group', url: `https://t.me/c/1234567890/${l.controlId}`,
      });
      // Carol never started the bot: no DM attempt when outbid
      await bid(carol(), l, 125_00);
      await bid(alice(), l, 135_00);
      expect(dmsTo(CAROL)).toHaveLength(0);
      // Carol's bid outbid Bob (who never started the bot → no DM); Alice was outbid only once
      expect(dmsTo(ALICE).filter((c) => /^You were outbid/.test(c.payload.text))).toHaveLength(1);
      expect(dmsTo(BOB)).toHaveLength(0);
    });

    it('a 403 on the outbid DM clears has_started_bot', async () => {
      const l = await liveLot();
      await alice().text('/start');
      await bid(alice(), l, 105_00);
      tg.onCall = (c) => (c.method === 'sendMessage' && c.payload.chat_id === ALICE ? { error_code: 403, description: 'Forbidden: bot was blocked by the user' } : undefined);
      await bid(bob(), l, 115_00);
      expect((await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(ALICE) } })).hasStartedBot).toBe(false);
    });

    it.each(['left', 'kicked', 'restricted'])('only group members can bid (status %s is rejected)', async (status) => {
      const l = await liveLot();
      tg.memberStatus.set(BOB, status);
      expect(await bid(bob(), l, 105_00)).toMatchObject({
        text: 'Only members of the auction group can bid. Join the group first.', show_alert: true,
      });
      expect(await prisma.bid.count()).toBe(0);
    });

    it.each(['administrator', 'creator'])('%s can bid', async (status) => {
      const l = await liveLot();
      tg.memberStatus.set(BOB, status);
      expect((await bid(bob(), l, 105_00))!.text).toMatch(/^✅/);
    });

    it('a member who later leaves the group still wins (membership is checked only when bidding)', async () => {
      const l = await liveLot();
      await bid(alice(), l, 105_00);
      tg.memberStatus.set(ALICE, 'left');
      nowMs = l.endsAt.getTime();
      await rt.tick();
      expect((await lot(l.id))).toMatchObject({ status: 'closed', leader: { telegramId: BigInt(ALICE) } });
    });

    it('anti-sniping: a bid in the last 2 minutes extends ends_at to now + 2 min', async () => {
      const l = await liveLot();
      nowMs = l.endsAt.getTime() - 90_000;
      const ans = await bid(alice(), l, 105_00);
      expect(ans!.text).toBe('✅ Your bid of $105 is in — you’re the leader! The auction was extended by 2 minutes.');
      const a = await lot(l.id);
      expect(a.endsAt!.getTime()).toBe(nowMs + ANTI_SNIPE_MS);
      expect(a.extensionCount).toBe(1);
      expect((await prisma.bid.findFirstOrThrow()).extendedEndsAt!.getTime()).toBe(nowMs + ANTI_SNIPE_MS);

      // A bid with more than 2 minutes left does not extend
      nowMs += 1000;
      await bid(bob(), l, 115_00);
      expect((await lot(l.id)).extensionCount).toBe(2); // still inside the (extended) last 2 minutes
    });

    it('rejects bids after ends_at, on cancelled lots, and on unknown lots', async () => {
      const l = await liveLot();
      nowMs = l.endsAt.getTime();
      expect((await bid(alice(), l, 105_00))!.text).toBe('This auction has ended.');
      const l2 = await liveLot({ title: 'Other' });
      await rt.auctions.cancel(l2.id);
      expect((await bid(alice(), l2, 105_00))!.text).toBe('This auction was cancelled.');
      expect((await bid(alice(), { id: 99_999, controlId: 1 }, 105_00))!.text).toBe('This lot no longer exists.');
      expect(await prisma.bid.count()).toBe(0);
    });

    it('concurrent presses at the same price: exactly one winner per price level', async () => {
      const l = await liveLot();
      const users = Array.from({ length: 10 }, (_, i) => tg.user(2000 + i, `U${i}`));
      let expected = 105_00;
      for (let round = 0; round < 5; round++) {
        const answers = await Promise.all(users.map((u) => bid(u, l, expected)));
        const accepted = answers.filter((a) => a?.text?.startsWith('✅'));
        expect(accepted).toHaveLength(1);
        // everyone else: price moved, or (if they were already leading) already leader
        for (const a of answers) if (!a?.text?.startsWith('✅')) expect(a?.text).toMatch(/Price moved|already the leader/);
        const a = await lot(l.id);
        expect(a.bidCount).toBe(round + 1);
        expected = nextBidCents(Math.round(Number(a.currentPriceUsd) * 100), 5);
      }
      const bids = await prisma.bid.findMany({ orderBy: { id: 'asc' } });
      const amounts = bids.map((b) => Number(b.amountUsd));
      expect(amounts).toEqual([105, 115, 125, 135, 145]);
      expect(new Set(bids.map((b) => `${b.amountUsd}`)).size).toBe(bids.length);
      const a = await lot(l.id);
      expect(a.leaderUserId).toBe(bids.at(-1)!.userId);
      expect(Number(a.currentPriceUsd)).toBe(145);
    });

    it('a new user double-tapping Bid gets one bid, no error', async () => {
      const l = await liveLot();
      const dave = tg.user(4004, 'Dave');
      const answers = await Promise.all([bid(dave, l, 105_00), bid(dave, l, 105_00)]);
      expect(answers.map((a) => a!.text).sort()).toEqual([
        'You’re already the leader at $105.',
        '✅ Your bid of $105 is in — you’re the leader!',
      ].sort());
      expect(await prisma.user.count({ where: { telegramId: 4004n } })).toBe(1);
    });
  });

  describe('countdown', () => {
    it('edits every 60s, then every 10s in the last minute, every 5s in the last 15s', async () => {
      const l = await liveLot();
      const editsAfter = async (advanceMs: number) => {
        nowMs += advanceMs;
        const before = groupEdits().length;
        await rt.tick();
        return groupEdits().length - before;
      };
      expect(await editsAfter(0)).toBe(1); // first tick after (re)start
      expect(await editsAfter(30_000)).toBe(0);
      expect(await editsAfter(30_000)).toBe(1);
      expect(controlContent(groupEdits().at(-1)!)).toContain('<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Ends in <b>59m</b>');

      nowMs = l.endsAt.getTime() - 50_000; // last minute
      expect(await editsAfter(0)).toBe(1);
      expect(controlContent(groupEdits().at(-1)!)).toContain('<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Ends in <b>50s</b>');
      expect(await editsAfter(5_000)).toBe(0);
      expect(await editsAfter(5_000)).toBe(1); // 10s cadence
      nowMs = l.endsAt.getTime() - 14_000; // last 15s
      expect(await editsAfter(0)).toBe(1);
      expect(await editsAfter(5_000)).toBe(1); // 5s cadence
      expect(controlContent(groupEdits().at(-1)!)).toContain('<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Ends in <b>9s</b>');
    });

    it('respects the per-group edit budget across lots', async () => {
      const l1 = await liveLot({ title: 'A' });
      const l2 = await liveLot({ title: 'B' });
      await rt.tick();
      expect(groupEdits()).toHaveLength(1); // one edit per ~3.3s per group
      nowMs += 3_400;
      await rt.tick();
      expect(groupEdits().map((e) => e.payload.message_id).sort()).toEqual([l1.controlId, l2.controlId].sort());
    });
  });

  describe('closing', () => {
    it('closes at ends_at: final edit, group announcement, winner DM, admin summary with runner-ups', async () => {
      const l = await liveLot();
      await alice().text('/start');
      await bob().text('/start');
      await bid(alice(), l, 105_00);
      await bid(bob(), l, 115_00);
      await bid(carol(), l, 125_00);
      await bid(bob(), l, 135_00);
      tg.take();

      nowMs = l.endsAt.getTime() - 1;
      await rt.tick();
      expect((await lot(l.id)).status).toBe('live');

      nowMs = l.endsAt.getTime();
      await rt.tick();
      const a = await lot(l.id);
      expect(a).toMatchObject({ status: 'closed', bidCount: 4, leader: { telegramId: BigInt(BOB) } });
      expect(a.closedAt!.getTime()).toBe(nowMs);
      // The countdown edit one tick earlier used this group's edit budget (~3.3s), so the
      // final edit goes out on the next tick — the rate limiter applies to it too.
      nowMs += 3_400;
      await rt.tick();

      const final = groupEdits().at(-1)!.payload;
      expect(final.message_id).toBe(l.controlId);
      expect(final.caption ?? final.text).toContain('🏁 <b>Sold for $135</b>\n<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Winner: @bob · 4 bids');
      expect(final.reply_markup).toBeUndefined();

      const announce = tg.callsTo('sendAnimation', GROUP).at(-1)!;
      expect(announce.payload.animation).toMatch(/^https:\/\/not\.ams3\.cdn\.digitaloceanspaces\.com\/auction\/finished\/([1-9]|10)\.gif$/);
      expect(announce.payload.caption).toBe(
        'Leica M3\n\n<blockquote><tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Winning bid: <b>$135</b>\n<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Winner: @bob\n<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Total bids: 4</blockquote>\n\n' +
          'Congrats, @bob! We’d love to hear the first thing you make on it\n\nAnd thanks to everyone who took part',
      );
      expect(announce.payload.reply_parameters).toEqual({ message_id: l.controlId, allow_sending_without_reply: true });
      expect(a.resultMessageId).toEqual(expect.any(Number));

      const [winnerDm] = dmsTo(BOB).filter((c) => /You won/.test(c.payload.text));
      expect(winnerDm.payload.text).toBe('🎉 You won “Leica M3” for <b>$135</b>!\nAn admin will contact you about payment and delivery.\n\nYour 100 ⭐ deposit stays active, so you can keep bidding. You can withdraw it once the sale is completed.');

      const summary = dmsTo(ADMIN_ID).at(-1)!.payload.text as string;
      expect(summary).toContain(`🏁 Lot #${l.id} “Leica M3” closed.`);
      expect(summary).toContain(`<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Winner: <a href="tg://user?id=${BOB}">@bob</a> (id ${BOB}) — <b>$135</b>`);
      expect(summary).toContain('🔨 4 bids from 3 bidders.');
      expect(summary).toContain(`2. <a href="tg://user?id=${CAROL}">Carol</a> (id ${CAROL}) — $125`);
      expect(summary).toContain(`3. <a href="tg://user?id=${ALICE}">@alice</a> (id ${ALICE}) — $105`);
      expect(summary).toContain('✉️ The winner has been told');

      // Exactly once
      tg.take();
      nowMs += 10_000;
      await rt.tick();
      expect(tg.take().filter((c) => c.method === 'sendMessage' && (c.payload.chat_id === GROUP || c.payload.chat_id === BOB))).toEqual([]);
      // ledger untouched
      expect((await prisma.bid.findMany({ orderBy: { amountUsd: 'asc' } })).map((b) => Number(b.amountUsd))).toEqual([105, 115, 125, 135]);
    });

    it('winner announcement names the next lot in the series', async () => {
      const l = await liveLot({ title: 'NotPod Classic 1 of 3' });
      const admin = await prisma.user.findUniqueOrThrow({ where: { telegramId: BigInt(ADMIN_ID) } });
      await prisma.auction.create({
        data: { title: 'NotPod Classic 2 of 3', startPriceUsd: 100, currentPriceUsd: 100, createdByUserId: admin.id },
      });
      await bid(alice(), l, 105_00);
      nowMs = l.endsAt.getTime();
      await rt.tick();
      expect(tg.callsTo('sendAnimation', GROUP).at(-1)!.payload.caption).toBe(
        'NotPod Classic 1 of 3\n\n<blockquote><tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Winning bid: <b>$105</b>\n<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Winner: @alice\n<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Total bids: 1</blockquote>\n\n' +
          'Congrats, @alice! We’d love to hear the first thing you make on it\n\nAnd thanks to everyone who took part\n\n' +
          '<tg-emoji emoji-id="5273928391597274206">⎯️</tg-emoji><tg-emoji emoji-id="5271736171569917267">⎯️</tg-emoji><tg-emoji emoji-id="5271736171569917267">⎯️</tg-emoji><tg-emoji emoji-id="5273940889952101881">⎯️</tg-emoji>\n\nNext up: NotPod Classic 2 of 3\n\nWe’ll announce the start time here soon',
      );
    });

    it('no bids → "Closed without bids"', async () => {
      const l = await liveLot();
      nowMs = l.endsAt.getTime();
      await rt.tick();
      nowMs += 3_400;
      await rt.tick();
      expect(controlContent(groupEdits().at(-1)!)).toContain('🏁 <b>Closed without bids</b>');
      expect(groupEdits().at(-1)!.payload.reply_markup).toBeUndefined();
      expect(tg.callsTo('sendAnimation', GROUP).at(-1)!.payload.caption).toBe('🏁 “Leica M3” closed without bids.');
      expect(dmsTo(ADMIN_ID).at(-1)!.payload.text).toBe(`🏁 Lot #${l.id} “Leica M3” closed without bids.`);
    });

    it('winner who never started the bot: admin is told to contact them directly', async () => {
      const l = await liveLot();
      await bid(carol(), l, 105_00);
      nowMs = l.endsAt.getTime();
      await rt.tick();
      expect(dmsTo(CAROL)).toHaveLength(0);
      expect(dmsTo(ADMIN_ID).at(-1)!.payload.text).toContain('⚠️ I couldn’t message the winner');
    });

    it('a last-second bid extends the auction instead of losing to the closer', async () => {
      const l = await liveLot();
      nowMs = l.endsAt.getTime() - 1000;
      await bid(alice(), l, 105_00);
      nowMs = l.endsAt.getTime(); // original deadline
      await rt.tick();
      expect((await lot(l.id)).status).toBe('live');
      nowMs = l.endsAt.getTime() - 1000 + ANTI_SNIPE_MS;
      await rt.tick();
      expect((await lot(l.id)).status).toBe('closed');
    });

    it('after a restart: closes lots that expired while down and resumes countdowns', async () => {
      const expired = await liveLot({ title: 'Expired' });
      await bid(alice(), expired, 105_00);
      const running = await liveLot({ title: 'Running', durationMinutes: 600 });

      // "Restart": a fresh runtime (empty memory), clock past the first lot's end
      nowMs = expired.endsAt.getTime() + 30 * MIN;
      ({ tg, rt } = testRuntime(prisma, { now }));
      await rt.tick();
      expect((await lot(expired.id)).status).toBe('closed');
      expect(tg.callsTo('sendAnimation', GROUP)[0].payload.caption).toContain('<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Winner: @alice');
      expect((await lot(running.id)).status).toBe('live');
      nowMs += 3_400;
      await rt.tick();
      const edited = groupEdits().map((e) => e.payload.message_id);
      expect(edited).toEqual(expect.arrayContaining([expired.controlId, running.controlId]));
    });

    it('retries the group announcement if it fails, and tells the admin once', async () => {
      const l = await liveLot();
      await bob().text('/start');
      await bid(bob(), l, 105_00);
      let fail = true;
      tg.onCall = (c) => (fail && c.method === 'sendAnimation' && c.payload.chat_id === GROUP ? { error_code: 500, description: 'Internal Server Error' } : undefined);
      nowMs = l.endsAt.getTime();
      await rt.tick();
      await rt.tick();
      expect((await lot(l.id))).toMatchObject({ status: 'closed', resultMessageId: null });
      expect(dmsTo(ADMIN_ID).filter((c) => /couldn’t post the result/.test(c.payload.text))).toHaveLength(1);
      const won = () => dmsTo(BOB).filter((c) => /You won/.test(c.payload.text));
      expect(won()).toHaveLength(0); // winner DM waits for the group announcement

      fail = false;
      await rt.tick();
      expect((await lot(l.id)).resultMessageId).toEqual(expect.any(Number));
      expect(won()).toHaveLength(1);
      await rt.tick();
      expect(won()).toHaveLength(1);
    });
  });
});
