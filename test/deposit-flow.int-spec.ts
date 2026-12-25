import type { PrismaService } from '../src/prisma/prisma.service';
import type { Runtime } from '../src/runtime';
import { AuctionsController } from '../src/auctions/auctions.controller';
import { LEDGER_INTERVAL_MS } from '../src/deposits/deposit.worker';
import { testPrisma, truncateAll } from './harness/db';
import { FakeTelegram } from './harness/fake-telegram';
import { ADMIN_ID, giveDeposit, GROUP, testRuntime } from './harness/runtime';

const ALICE = 1001;
const BOB = 1002;
const CAROL = 1003;
const JOIN_URL = 'https://t.me/test_auction_bot?start=join';
const SPLIT = 'https://split.tg/cultofnot';

describe('deposit flows (integration: real handlers + MySQL, fake Telegram)', () => {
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

  const alice = () => tg.user(ALICE, 'Alice', 'Alice_X');
  const bob = () => tg.user(BOB, 'Bob', 'bobby');
  const admin = () => tg.user(ADMIN_ID, 'Ada', 'ada');
  const depositOf = (id: number) => prisma.deposit.findFirstOrThrow({ where: { userId: BigInt(id) }, orderBy: { createdAt: 'desc' } });
  const statuses = async () => (await prisma.deposit.findMany({ orderBy: { createdAt: 'asc' } })).map((d) => d.status);
  const textsTo = (id: number) => tg.callsTo('sendMessage', id).map((c) => c.payload.text as string);
  const refunds = () => tg.callsTo('refundStarPayment');

  async function liveLot(title = 'Leica') {
    const { id } = await prisma.auction.create({
      data: {
        title, status: 'live', startPriceUsd: 100, currentPriceUsd: 100, startsAt: now(), publishedAt: now(),
        endsAt: new Date(nowMs + 3_600_000), chatId: BigInt(GROUP), controlMessageId: 50,
      },
    });
    return id;
  }
  const lot = (id: number) => prisma.auction.findUniqueOrThrow({ where: { id }, include: { leader: true } });
  const bid = (u: ReturnType<typeof alice>, id: number, usd: number) => u.pressInGroup(GROUP, 50, `bid:${id}:${usd * 100}`);
  async function endLot(id: number) {
    nowMs = (await lot(id)).endsAt!.getTime();
    await rt.tick();
  }

  describe('joining and paying', () => {
    it('/start explains the deposit and offers Join; with a deposit it lists the auctions', async () => {
      await alice().text('/start');
      const intro = tg.callsTo('sendMessage', ALICE)[0].payload;
      expect(intro.text).toContain('100 ⭐');
      expect(intro.reply_markup.inline_keyboard).toEqual([
        [{ text: 'Buy Stars ⭐', url: SPLIT }],
        [{ text: 'Join (deposit 100 ⭐)', callback_data: 'dep:join' }],
      ]);
      await giveDeposit(rt, ALICE);
      await liveLot('Leica <M3>');
      await alice().text('/start');
      expect(textsTo(ALICE).at(-1)).toBe('You’re in ✅\n\n🟢 Leica &lt;M3&gt;, ends in 1h');
    });

    it.each(['/join', '/start join', 'button'])('%s sends the rules and an invoice; paying activates the deposit', async (how) => {
      await (how === 'button' ? alice().press('dep:join') : alice().text(how));
      const d = await depositOf(ALICE);
      expect(tg.callsTo('sendMessage', ALICE)[0].payload.reply_markup.inline_keyboard[0][0].url).toBe(SPLIT);
      expect(tg.callsTo('sendInvoice', ALICE)[0].payload).toMatchObject({
        payload: d.id, currency: 'XTR', provider_token: '', start_parameter: 'join', prices: [{ label: 'Bidding deposit', amount: 100 }],
      });
      expect(await alice().preCheckout(d.id, 100)).toMatchObject({ ok: true });
      await alice().paid(d.id, 100, 'ch-1');
      expect(await depositOf(ALICE)).toMatchObject({ status: 'active', telegramPaymentChargeId: 'ch-1' });
      const confirm = tg.callsTo('sendMessage', ALICE).at(-1)!.payload;
      expect(confirm.text).toContain('You’re in ✅');
      expect(confirm.reply_markup.inline_keyboard[0][0].url).toBe('https://t.me/+invite');

      await alice().text('/join');
      expect(textsTo(ALICE).at(-1)).toBe('You’re in ✅');
      expect(tg.callsTo('sendInvoice')).toHaveLength(1);
    });

    it('a payment from another user or of another amount never activates a deposit', async () => {
      await alice().text('/join');
      const { id } = await depositOf(ALICE);
      await bob().paid(id, 100, 'ch-bob');
      await alice().paid(id, 1, 'ch-cheap');
      expect((await prisma.deposit.findUniqueOrThrow({ where: { id } })).status).toBe('pending');
      const stray = await prisma.deposit.findMany({ where: { status: 'unmatched' }, orderBy: { amountStars: 'desc' } });
      expect(stray.map((d) => [d.userId, d.amountStars])).toEqual([[BigInt(BOB), 100], [BigInt(ALICE), 1]]); // each stays with its payer
    });

    it('a second /join sends the same deposit’s invoice again', async () => {
      await alice().text('/join');
      await alice().text('/join');
      const [a, b] = tg.callsTo('sendInvoice');
      expect(a.payload.payload).toBe(b.payload.payload);
      expect(await prisma.deposit.count()).toBe(1);
    });

    it('someone outside the group gets the group link and no invoice', async () => {
      tg.memberStatus.set(ALICE, 'left');
      await alice().text('/join');
      expect(tg.callsTo('sendMessage', ALICE)[0].payload.reply_markup.inline_keyboard[0][0].url).toBe('https://t.me/+invite');
      expect(await prisma.deposit.count()).toBe(0);
    });

    it('pre-checkout refuses unknown, foreign, wrong-amount, expired and already-paid invoices', async () => {
      await alice().text('/join');
      const { id } = await depositOf(ALICE);
      expect(await alice().preCheckout('nope', 100)).toMatchObject({ ok: false });
      expect((await bob().preCheckout(id, 100))!.error_message).toContain('someone else');
      expect((await alice().preCheckout(id, 99))!.error_message).toContain('amount');
      await alice().paid(id, 100, 'ch-1');
      expect((await alice().preCheckout(id, 100))!.error_message).toContain('already have an active deposit');
      await bob().text('/join');
      nowMs += 24 * 3_600_000 + 1;
      await rt.tick();
      expect((await bob().preCheckout((await depositOf(BOB)).id, 100))!.error_message).toContain('expired');
    });

    it('a repeated successful_payment changes nothing', async () => {
      await alice().text('/join');
      const { id } = await depositOf(ALICE);
      await Promise.all([alice().paid(id, 100, 'ch-1'), alice().paid(id, 100, 'ch-1')]);
      await alice().paid(id, 100, 'ch-1');
      expect(await statuses()).toEqual(['active']);
      expect(textsTo(ALICE).filter((t) => t.includes('You’re in ✅'))).toHaveLength(1);
    });

    it('a payment that can’t be credited is kept for the admin, never refunded automatically', async () => {
      await alice().text('/join');
      const { id } = await depositOf(ALICE);
      nowMs += 24 * 3_600_000 + 1;
      await rt.tick();
      await alice().paid(id, 100, 'ch-late');
      await rt.tick();
      expect((await statuses()).sort()).toEqual(['expired', 'unmatched']);
      expect(refunds()).toHaveLength(0);
      const stray = await prisma.deposit.findFirstOrThrow({ where: { status: 'unmatched' } });
      expect(textsTo(ADMIN_ID).at(-1)).toContain(`/refund ${stray.id}`);

      await alice().text(`/refund ${stray.id}`); // not an admin
      expect((await prisma.deposit.findUniqueOrThrow({ where: { id: stray.id } })).status).toBe('unmatched');
      await admin().text(`/refund ${stray.id.slice(0, 8)}`);
      await rt.tick();
      expect(refunds().map((c) => c.payload)).toEqual([{ user_id: ALICE, telegram_payment_charge_id: 'ch-late' }]);
      expect((await prisma.deposit.findUniqueOrThrow({ where: { id: stray.id } })).status).toBe('refunded');
    });
  });

  describe('bidding gate', () => {
    it('without a deposit, Bid opens the bot at the deposit', async () => {
      const id = await liveLot();
      expect(await bid(alice(), id, 105)).toMatchObject({ url: JOIN_URL });
      expect(await prisma.bid.count()).toBe(0);
    });

    it('the lead moves the backing; leading one lot blocks bidding on another until outbid', async () => {
      const [a, b] = [await liveLot('Lot A'), await liveLot('Lot B')];
      await giveDeposit(rt, ALICE);
      await giveDeposit(rt, BOB);
      await bid(alice(), a, 105);
      expect((await depositOf(ALICE)).backingAuctionId).toBe(a);
      expect(await bid(alice(), b, 105)).toMatchObject({
        text: 'Your deposit is already backing your lead on Lot A. Win or get outbid first.', show_alert: true,
      });
      await bid(bob(), a, 115);
      expect((await depositOf(ALICE)).backingAuctionId).toBeNull();
      expect((await depositOf(BOB)).backingAuctionId).toBe(a);
      expect((await bid(alice(), b, 105))!.text).toMatch(/^✅/);
    });

    it('concurrent bids by one user in two auctions: one lead', async () => {
      const lots = [await liveLot('A'), await liveLot('B')];
      await giveDeposit(rt, ALICE);
      const answers = await Promise.all(lots.map((id) => bid(alice(), id, 105)));
      expect(answers.filter((r) => r!.text!.startsWith('✅'))).toHaveLength(1);
      expect(await prisma.auction.count({ where: { leaderUserId: { not: null } } })).toBe(1);
    });

    it('two leaders swapping auctions at the same time never fail or share a deposit', async () => {
      const [a, b] = [await liveLot('A'), await liveLot('B')];
      await giveDeposit(rt, ALICE);
      await giveDeposit(rt, BOB);
      await bid(alice(), a, 105);
      await bid(bob(), b, 105);
      const r = await Promise.all([bid(bob(), a, 115), bid(alice(), b, 115)]);
      expect(r.map((x) => x!.text)).not.toContainEqual(expect.stringContaining('went wrong'));
      for (const [id, user] of [[a, ALICE], [b, BOB]] as const) {
        expect((await lot(id)).leader!.telegramId).toBe(BigInt(user));
        expect((await depositOf(user)).backingAuctionId).toBe(id);
      }
    });
  });

  describe('settlement and withdrawal', () => {
    it('the winner keeps an active deposit: they can bid again, and withdraw it once every lot is sold', async () => {
      const id = await liveLot();
      await giveDeposit(rt, ALICE);
      await giveDeposit(rt, BOB);
      await bid(alice(), id, 105);
      await bid(bob(), id, 115);
      await endLot(id);
      expect(await depositOf(BOB)).toMatchObject({ status: 'active', backingAuctionId: null });
      expect(await depositOf(ALICE)).toMatchObject({ status: 'active', backingAuctionId: null });
      const next = await liveLot('Next');
      expect((await bid(bob(), next, 105))!.text).toMatch(/^✅/);
      await bob().text('/withdraw');
      expect((await depositOf(BOB)).status).toBe('active'); // leading a live lot
      await endLot(next);
      // Nobody gets out before every sale is completed: not the winner, nor a bidder who lost.
      for (const [sold, title] of [[id, 'Leica'], [next, 'Next']] as const) {
        for (const u of [alice(), bob()]) {
          await u.text('/withdraw');
          expect(textsTo(u.id).at(-1)).toBe(`The sale of “${title}” isn’t completed yet. You can withdraw your deposit once it is.`);
        }
        await bob().text(`/sold ${sold}`); // not an admin
        expect((await lot(sold)).status).toBe('closed');
        await admin().text(`/sold ${sold}`);
        expect(await lot(sold)).toMatchObject({ status: 'sold', soldAt: now() });
        expect(textsTo(BOB).at(-1)).toContain(`The sale of “${title}” is completed`);
      }
      await admin().text(`/sold ${id}`);
      expect(textsTo(ADMIN_ID).at(-1)).toContain('already sold');
      await alice().text('/withdraw');
      await bob().text('/withdraw');
      await rt.tick();
      expect((await depositOf(BOB)).status).toBe('refunded');
      expect((await depositOf(ALICE)).status).toBe('refunded');
      expect(refunds()).toHaveLength(2);
    });

    it('a live lot led by someone without a deposit (from before this feature) closes normally', async () => {
      const id = await liveLot();
      const u = await rt.users.upsertFromTelegram({ id: CAROL, first_name: 'Carol' });
      await prisma.bid.create({ data: { auctionId: id, userId: u.id, bidderFirstName: 'Carol', amountUsd: 105 } });
      await prisma.auction.update({ where: { id }, data: { leaderUserId: u.id, bidCount: 1, currentPriceUsd: 105 } });
      await endLot(id);
      expect(await lot(id)).toMatchObject({ status: 'closed', leader: { telegramId: BigInt(CAROL) }, resultMessageId: expect.any(Number) });
    });

    it('a lot that ended while the app was down closes after the restart and frees the winner’s deposit', async () => {
      const id = await liveLot();
      await giveDeposit(rt, ALICE);
      await bid(alice(), id, 105);
      ({ tg, rt } = testRuntime(prisma, { now }));
      await endLot(id);
      expect(await lot(id)).toMatchObject({ status: 'closed', leader: { telegramId: BigInt(ALICE) } });
      expect(await depositOf(ALICE)).toMatchObject({ status: 'active', backingAuctionId: null });
    });

    it('a withdrawal racing the close never lets the winner out before the sale', async () => {
      await giveDeposit(rt, ALICE);
      for (let i = 0; i < 10; i++) {
        const id = await liveLot(`Race ${i}`);
        expect((await bid(alice(), id, 105))!.text).toMatch(/^✅/);
        nowMs = (await lot(id)).endsAt!.getTime();
        const { id: depositId } = await depositOf(ALICE);
        // Straight to the last guard, without /withdraw's own checks.
        const [, r] = await Promise.all([
          rt.closer.runOnce(),
          rt.deposits.transition(depositId, { to: 'refund_pending' }, { actor: 'system', reason: 'race' }).then(() => 'out', (e) => e.reason),
        ]);
        expect(['backing_lead', 'unsold_lot']).toContain(r);
        await admin().text(`/sold ${id}`);
      }
    });

    it('/sold is refused for lots that are live, unknown or have no winner', async () => {
      const id = await liveLot();
      await admin().text(`/sold ${id}`);
      expect(textsTo(ADMIN_ID).at(-1)).toContain('is live');
      await endLot(id);
      await admin().text(`/sold ${id}`);
      expect(textsTo(ADMIN_ID).at(-1)).toContain('has no winner');
      await admin().text('/sold 9999');
      expect(textsTo(ADMIN_ID).at(-1)).toContain('not found');
    });

    it('cancelling releases the leader’s deposit', async () => {
      const id = await liveLot();
      await giveDeposit(rt, ALICE);
      await bid(alice(), id, 105);
      await rt.auctions.cancel(id);
      expect(await depositOf(ALICE)).toMatchObject({ status: 'active', backingAuctionId: null });
    });

    it('/withdraw needs a paid deposit and no live auction, then refunds once', async () => {
      await alice().text('/withdraw');
      expect(textsTo(ALICE).at(-1)).toContain('no deposit');
      await alice().text('/join');
      await alice().text('/withdraw');
      expect(textsTo(ALICE).at(-1)).toContain('haven’t paid');
      await giveDeposit(rt, ALICE);
      const id = await liveLot(); // not even bidding there
      await alice().text('/withdraw');
      expect(textsTo(ALICE).at(-1)).toContain('while an auction is live');
      expect((await depositOf(ALICE)).status).toBe('active');

      await endLot(id);
      await alice().text('/withdraw');
      expect((await depositOf(ALICE)).status).toBe('refund_pending');
      await rt.tick();
      const d = await depositOf(ALICE);
      await alice().refunded(d.id, 100, d.telegramPaymentChargeId!); // Telegram's own message about it
      await rt.tick();
      expect(await depositOf(ALICE)).toMatchObject({ status: 'refunded', refundedAt: now() });
      expect(refunds()).toHaveLength(1);
      expect(textsTo(ALICE).filter((t) => t === '100 ⭐ refunded.')).toHaveLength(1);
    });

    it('a refund that keeps failing: 3 attempts with backoff → refund_failed + admin alert; /refund_retry recovers', async () => {
      await giveDeposit(rt, ALICE);
      await alice().text('/withdraw');
      tg.onCall = (c) => (c.method === 'refundStarPayment' ? { error_code: 400, description: 'Bad Request: OOPS' } : undefined);
      await rt.tick();
      await rt.tick(); // too early for the next attempt
      expect(refunds()).toHaveLength(1);
      nowMs += 30_000;
      await rt.tick();
      expect((await depositOf(ALICE)).status).toBe('refund_pending');
      nowMs += 120_000;
      await rt.tick();
      expect(refunds()).toHaveLength(3);
      const d = await depositOf(ALICE);
      expect(d).toMatchObject({ status: 'refund_failed', refundAttempts: 3, refundError: '400: Bad Request: OOPS' });
      expect(textsTo(ADMIN_ID).filter((t) => t.includes(`/refund_retry ${d.id}`))).toHaveLength(1);

      tg.onCall = undefined;
      await admin().text(`/refund_retry ${d.id}`);
      await rt.tick();
      expect(await depositOf(ALICE)).toMatchObject({ status: 'refunded', refundError: null });
    });

    it('withdraw racing itself and a bid: one refund at most, and never while leading', async () => {
      await giveDeposit(rt, ALICE);
      await Promise.all([alice().text('/withdraw'), alice().text('/withdraw')]);
      await rt.tick();
      await rt.tick();
      expect(refunds()).toHaveLength(1);

      for (let i = 0; i < 10; i++) {
        nowMs += 1000;
        const d = await giveDeposit(rt, BOB);
        const id = await liveLot(`Race ${i}`);
        // The withdrawal skips its live check, as if the lot had gone live right after it.
        await Promise.all([
          bid(bob(), id, 105),
          rt.deposits.transition(d.id, { to: 'refund_pending' }, { actor: 'system', reason: 'race' }).catch(() => undefined),
        ]);
        const [after, l] = [await prisma.deposit.findUniqueOrThrow({ where: { id: d.id } }), await lot(id)];
        expect([after.status, l.leader !== null]).toEqual(after.status === 'active' ? ['active', true] : ['refund_pending', false]);
        await rt.auctions.cancel(id);
      }
    });

    it('restart after Telegram refunded but before we saved it: completes without an error', async () => {
      await giveDeposit(rt, ALICE);
      await alice().text('/withdraw');
      ({ tg, rt } = testRuntime(prisma, { now }));
      tg.onCall = (c) => (c.method === 'refundStarPayment' ? { error_code: 400, description: 'Bad Request: CHARGE_ALREADY_REFUNDED' } : undefined);
      await rt.tick();
      expect((await depositOf(ALICE)).status).toBe('refunded');
    });
  });

  describe('Stars refunded by an app store', () => {
    const appStoreRefund = async (u: ReturnType<typeof alice>) => {
      const d = await depositOf(u.id);
      await u.refunded(d.id, 100, d.telegramPaymentChargeId!);
    };

    it('removes the leader: the previous bidder leads again, the price drops back and bidding goes on', async () => {
      const id = await liveLot();
      for (const u of [alice(), bob()]) {
        await u.text('/start');
        await giveDeposit(rt, u.id);
      }
      await bid(alice(), id, 105);
      await bid(bob(), id, 115);
      await appStoreRefund(bob());

      expect((await depositOf(BOB)).status).toBe('revoked');
      const a = await lot(id);
      expect(a).toMatchObject({ bidCount: 1, leader: { telegramId: BigInt(ALICE) } });
      expect(Number(a.currentPriceUsd)).toBe(105);
      expect((await depositOf(ALICE)).backingAuctionId).toBe(id);
      expect(textsTo(BOB).at(-1)).toContain('no longer valid');
      expect(textsTo(ALICE).at(-1)).toContain('leading “Leica” again at <b>$105</b>');
      expect(textsTo(ADMIN_ID).at(-1)).toContain('refunded outside the bot');
      await rt.editQueue.processDue();
      expect(tg.callsTo('editMessageText', GROUP).at(-1)!.payload.text).toContain('@Alice_X');
      expect(refunds()).toHaveLength(0);

      // No access until a new deposit; then the same price level works again.
      expect(await bid(bob(), id, 115)).toMatchObject({ url: JOIN_URL });
      nowMs += 1000;
      await giveDeposit(rt, BOB);
      expect((await bid(bob(), id, 115))!.text).toMatch(/^✅/);
      expect(await prisma.bid.count()).toBe(3); // the ledger keeps every bid
      const history = await new AuctionsController(prisma).bids(id);
      expect(history.map((b) => b.amountUsd).sort()).toEqual([105, 115]);
      await endLot(id);
      expect((await lot(id)).leader!.telegramId).toBe(BigInt(BOB));
    });

    it('the only bidder is removed: the lot goes back to its start price', async () => {
      const id = await liveLot();
      await giveDeposit(rt, ALICE);
      await bid(alice(), id, 105);
      await appStoreRefund(alice());
      expect(await lot(id)).toMatchObject({ bidCount: 0, leaderUserId: null });
      await giveDeposit(rt, BOB);
      expect((await bid(bob(), id, 105))!.text).toMatch(/^✅/);
    });

    it('a previous bidder now leading elsewhere is skipped', async () => {
      const [a, b] = [await liveLot('A'), await liveLot('B')];
      for (const u of [ALICE, BOB, CAROL]) await giveDeposit(rt, u);
      await bid(tg.user(CAROL, 'Carol'), a, 105);
      await bid(alice(), a, 115);
      await bid(bob(), a, 125);
      await bid(alice(), b, 105);
      await appStoreRefund(bob());
      expect((await lot(a)).leader!.telegramId).toBe(BigInt(CAROL));
      expect((await lot(b)).leader!.telegramId).toBe(BigInt(ALICE));
    });

    it('a bid racing the refund never leaves a revoked leader', async () => {
      const id = await liveLot();
      await giveDeposit(rt, ALICE);
      await giveDeposit(rt, BOB);
      await bid(alice(), id, 105);
      await Promise.all([appStoreRefund(alice()), bid(bob(), id, 115), bid(bob(), id, 105)]);
      expect((await depositOf(ALICE)).status).toBe('revoked');
      const leader = (await lot(id)).leader;
      expect(leader === null || leader.telegramId === BigInt(BOB)).toBe(true);
      expect((await depositOf(BOB)).backingAuctionId).toBe(leader ? id : null);
    });

    it('fake high bid from a second account, refunded at the end: others are told and get time to bid', async () => {
      const id = await liveLot();
      await giveDeposit(rt, ALICE);
      await giveDeposit(rt, BOB);
      await giveDeposit(rt, CAROL);
      await bid(alice(), id, 105);
      await bid(bob(), id, 115);
      nowMs = (await lot(id)).endsAt!.getTime() - 5_000;
      await appStoreRefund(bob());
      expect((await lot(id)).endsAt!.getTime()).toBe(nowMs + 120_000);
      const notice = tg.callsTo('sendMessage', GROUP).at(-1)!.payload;
      expect(notice.text).toBe('The top bid on Leica was removed.\n\n@Alice_X leads again at <b>$105</b>');
      const { callback_data } = notice.reply_markup.inline_keyboard[0][0];
      expect((await tg.user(CAROL, 'Carol').pressInGroup(GROUP, 51, callback_data))!.text).toMatch(/^✅/);
    });

    it('after winning: the deposit is revoked, the result stands and the admin is told', async () => {
      const id = await liveLot();
      await giveDeposit(rt, ALICE);
      await bid(alice(), id, 105);
      await endLot(id);
      await appStoreRefund(alice());
      expect((await depositOf(ALICE)).status).toBe('revoked');
      expect(textsTo(ADMIN_ID).at(-1)).toContain('refunded outside the bot');
      expect((await lot(id)).leader!.telegramId).toBe(BigInt(ALICE));
    });

    it('the transaction list catches payments and refunds whose message never arrived, once', async () => {
      await alice().text('/join');
      const { id } = await depositOf(ALICE);
      const user = { type: 'user', transaction_type: 'invoice_payment', user: { id: ALICE, is_bot: false, first_name: 'Alice' }, invoice_payload: id };
      tg.starTransactions.push({ id: 'ch-1', amount: 100, date: 1, source: user });
      await rt.tick();
      expect((await depositOf(ALICE)).status).toBe('active');
      tg.starTransactions.push({ id: 'fragment-1', amount: 5, date: 2, receiver: { type: 'fragment' } });
      tg.starTransactions.push({ id: 'ch-1', amount: 100, date: 2, receiver: { type: 'other' } }); // no payload
      nowMs += LEDGER_INTERVAL_MS;
      await rt.tick();
      expect((await depositOf(ALICE)).status).toBe('revoked');

      const { starTransactions } = tg;
      ({ tg, rt } = testRuntime(prisma, { now }));
      tg.starTransactions.push(...starTransactions);
      await rt.tick();
      expect(await prisma.depositEvent.count()).toBe(3);
      expect(textsTo(ALICE)).toEqual([]);
    });
  });

  describe('admin commands and support', () => {
    it('/deposits shows totals, and one user’s history by ID, @username or link', async () => {
      const id = await liveLot('Leica');
      await alice().text('/start');
      await giveDeposit(rt, ALICE);
      await bid(alice(), id, 105);
      await admin().text('/deposits');
      expect(textsTo(ADMIN_ID).at(-1)).toContain('active: 1 · 100 ⭐');
      expect(textsTo(ADMIN_ID).at(-1)).toContain(`@Alice_X (${ALICE}) → #${id} Leica`);
      for (const q of [`${ALICE}`, '@alice_x', 'ALICE_X', 'https://t.me/Alice_X']) {
        await admin().text(`/deposits ${q}`);
        const text = textsTo(ADMIN_ID).at(-1)!;
        expect(text).toContain(`@Alice_X · ID <code>${ALICE}</code> · Alice`);
        expect(text).toContain((await depositOf(ALICE)).id.slice(0, 8));
        expect(text).toContain(`backing lot #${id}`);
      }
    });

    it('/deposits: unknown and ambiguous usernames', async () => {
      await admin().text('/deposits @nobody');
      expect(textsTo(ADMIN_ID).at(-1)).toBe('No user @nobody. They may have changed their username, try their Telegram ID.');
      await rt.users.upsertFromTelegram({ id: ALICE, username: 'Shared', first_name: 'Alice' });
      await rt.users.upsertFromTelegram({ id: BOB, username: 'shared', first_name: 'Bob' });
      await admin().text('/deposits @shared');
      expect(textsTo(ADMIN_ID).at(-1)).toContain(String(ALICE));
      expect(textsTo(ADMIN_ID).at(-1)).toContain(String(BOB));
    });

    it('admin commands are refused to others; /forfeit waits until the lead is over', async () => {
      const d = await giveDeposit(rt, ALICE);
      for (const c of ['/deposits', `/forfeit ${d.id}`, `/refund_retry ${d.id}`, `/refund ${d.id}`]) {
        await alice().text(c);
        expect(textsTo(ALICE).at(-1)).toBe('This command is only for auction admins.');
      }
      const id = await liveLot();
      await bid(alice(), id, 105);
      await admin().text(`/forfeit ${d.id}`);
      expect(textsTo(ADMIN_ID).at(-1)).toContain('is backing a lead');
      await endLot(id);
      await admin().text(`/forfeit ${d.id}`);
      expect((await depositOf(ALICE)).status).toBe('forfeited');
      await alice().text('/withdraw');
      await rt.tick();
      expect(refunds()).toHaveLength(0);
      expect(await prisma.depositEvent.findFirst({ where: { toStatus: 'forfeited' } })).toMatchObject({ actor: `admin:${ADMIN_ID}` });
    });

    it('/paysupport and /terms', async () => {
      await admin().text('/start');
      await alice().text('/paysupport');
      const support = tg.callsTo('sendMessage', ALICE).at(-1)!.payload;
      expect(support.text).toContain('@ada');
      expect(support.reply_markup.inline_keyboard[0][0].url).toBe(SPLIT);
      await alice().text('/terms');
      expect(textsTo(ALICE).at(-1)).toContain('/withdraw');
    });

    it('group messages keep usernames current without marking the bot as started', async () => {
      await alice().textInGroup(GROUP, 'hi');
      expect(await prisma.user.findFirstOrThrow()).toMatchObject({ username: 'Alice_X', hasStartedBot: false });
    });
  });
});
