/* eslint-disable @typescript-eslint/no-explicit-any */
import { AuctionsService } from '../src/auctions/auctions.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { UsersService } from '../src/users/users.service';
import { testPrisma, truncateAll } from './harness/db';
import { FakeTelegram, TEST_BOT_INFO } from './harness/fake-telegram';
import { ADMIN_ID, testRuntime } from './harness/runtime';

describe('admin bot flows (integration: real handlers + MySQL, fake Telegram)', () => {
  let prisma: PrismaService;
  let auctions: AuctionsService;
  let tg: FakeTelegram;
  let admin: ReturnType<FakeTelegram['user']>;
  let stranger: ReturnType<FakeTelegram['user']>;

  beforeAll(async () => {
    prisma = testPrisma();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    await truncateAll(prisma);
    ({ tg, rt: { auctions } } = testRuntime(prisma));
    admin = tg.user(ADMIN_ID, 'Ada', 'ada_admin');
    stranger = tg.user(222_222, 'Sam');
  });

  afterEach(() => expect(tg.unansweredCallbacks()).toEqual([]));

  const lastText = () => tg.takeTexts().at(-1) ?? '';

  async function walkToPreview(opts: { photos?: string[] } = {}) {
    await admin.text('/new');
    expect(tg.takeTexts().join('\n')).toContain('Step 1/7 · Photos');
    for (const p of opts.photos ?? ['photo-A', 'photo-B']) await admin.photo(p, { media_group_id: 'album-1' });
    if ((opts.photos ?? ['a', 'b']).length < 5) await admin.press('wiz:images:done');
    expect(lastText()).toContain('Step 2/7 · Title');
    await admin.text('Leica M3 <1957>');
    expect(lastText()).toContain('Step 3/7 · Properties');
    await admin.text('Year: 1957\nCondition: Mint');
    expect(lastText()).toContain('Step 4/7 · Starting price');
    await admin.text('100');
    expect(lastText()).toContain('Step 5/7 · Bid step');
    await admin.press('wiz:step:skip'); // default 5%
    expect(lastText()).toContain('Step 6/7 · Duration');
    await admin.text('2d');
    expect(lastText()).toContain('Step 7/7 · Details link');
    await admin.press('wiz:link:skip');
  }

  it('walks the whole wizard, previews the post exactly as the group will see it, saves a draft', async () => {
    await walkToPreview();

    const preview = tg.take();
    const methods = preview.map((c) => c.method);
    expect(methods).not.toContain('sendMediaGroup'); // one message, not an album
    expect(methods).not.toContain('sendSticker');
    const control = preview.find((c) => c.method === 'sendPhoto')!;
    expect(control.payload.photo).toBe('photo-A'); // largest size of the first photo
    expect(control.payload.parse_mode).toBe('HTML');
    expect(control.payload.caption).toBe(
      [
        '<b>Leica M3 &lt;1957&gt;</b>', '',
        '• <b>Year:</b> 1957', '• <b>Condition:</b> Mint', '',
        '💰 Starting price: <b>$100</b>', '👑 No bids yet', '⏳ Runs for <b>2d</b> after publishing',
      ].join('\n'),
    );
    expect(control.payload.reply_markup.inline_keyboard).toEqual([
      [
        { text: '◀', callback_data: 'wiz:pic:1' },
        { text: '1/2', callback_data: 'wiz:pic:0' },
        { text: '▶', callback_data: 'wiz:pic:1' },
      ],
      [{ text: 'Bid $105', callback_data: 'wiz:preview:bid' }], // first bid follows the step rule
    ]);

    // The carousel works in the preview too
    await admin.press('wiz:pic:1');
    const swap = tg.take().find((c) => c.method === 'editMessageMedia')!;
    expect(swap.payload.media).toMatchObject({ type: 'photo', media: 'photo-B', caption: control.payload.caption });
    expect(swap.payload.reply_markup.inline_keyboard[0][1].text).toBe('2/2');

    await admin.press('wiz:preview:bid');
    expect(tg.take().find((c) => c.method === 'answerCallbackQuery')!.payload.text).toMatch(/preview/i);

    await admin.press('wiz:draft');
    expect(lastText()).toMatch(/Lot #\d+ saved as a draft/);

    const [lot] = await prisma.auction.findMany({ include: { images: { orderBy: { position: 'asc' } }, createdBy: true } });
    expect(lot).toMatchObject({
      status: 'draft', title: 'Leica M3 <1957>', stickerFileId: null, detailsUrl: null,
      durationMinutes: 2880, startsAt: null, endsAt: null, bidCount: 0, leaderUserId: null,
      properties: [{ key: 'Year', value: '1957' }, { key: 'Condition', value: 'Mint' }],
    });
    expect(lot.startPriceUsd.toString()).toBe('100');
    expect(lot.currentPriceUsd.toString()).toBe('100');
    expect(lot.bidStepPct.toString()).toBe('5');
    expect(lot.images.map((i) => [i.position, i.fileId, i.fileUniqueId])).toEqual([
      [0, 'photo-A', 'u-photo-A'], [1, 'photo-B', 'u-photo-B'],
    ]);
    expect(lot.createdBy).toMatchObject({ telegramId: BigInt(ADMIN_ID), username: 'ada_admin', hasStartedBot: true });
  });

  it('publish now → scheduled with starts_at; 5 photos auto-advance; no sticker in preview', async () => {
    await walkToPreview({ photos: ['p1', 'p2', 'p3', 'p4', 'p5'] });
    const preview = tg.take();
    expect(preview.some((c) => c.method === 'sendSticker')).toBe(false);
    const post = preview.find((c) => c.method === 'sendPhoto')!;
    expect(post.payload.photo).toBe('p1');
    expect(post.payload.reply_markup.inline_keyboard[0][1].text).toBe('1/5');

    const before = Date.now();
    await admin.press('wiz:publish');
    expect(lastText()).toMatch(/Lot #\d+ is scheduled/);
    const lot = await prisma.auction.findFirstOrThrow({ include: { images: true } });
    expect(lot.status).toBe('scheduled');
    expect(lot.startsAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(lot.endsAt).toBeNull(); // set by the publisher when it actually posts
    expect(lot.images).toHaveLength(5);
    expect(lot.stickerFileId).toBeNull();
  });

  it('re-asks on invalid input until it is valid', async () => {
    await admin.text('/new');
    await admin.press('wiz:images:done'); // no photos yet → nudged, stays on step 1
    expect(tg.take().find((c) => c.method === 'answerCallbackQuery')!.payload.text).toBe('Send at least one photo.');
    await admin.document('image/jpeg');
    expect(lastText()).toMatch(/send it as a photo/);
    await admin.photo('x');
    await admin.press('wiz:images:done');
    await admin.text('   '.padEnd(3)); // whitespace-only title
    expect(lastText()).toMatch(/can’t be empty/);
    await admin.text('x'.repeat(129));
    expect(lastText()).toMatch(/too long/);
    await admin.text('Camera');
    await admin.text('no colon here');
    expect(lastText()).toMatch(/Key: Value/);
    await admin.press('wiz:props:skip');
    for (const bad of ['abc', '0', '1.234']) {
      await admin.text(bad);
      expect(lastText()).toMatch(/⚠️/);
    }
    await admin.text('$1,250.50');
    await admin.text('0');
    expect(lastText()).toMatch(/more than 0%/);
    await admin.text('10%');
    await admin.text('tomorrow');
    expect(lastText()).toMatch(/duration like/);
    await admin.text('90m');
    await admin.text('example.com');
    expect(lastText()).toMatch(/https:\/\//);
    await admin.text('https://example.com/lot/7');
    const control = tg.take().find((c) => c.method === 'sendPhoto')!;
    expect(control.payload.caption).toContain('💰 Starting price: <b>$1,250.50</b>');
    expect(control.payload.caption).toContain('⏳ Runs for <b>1h 30m</b>');
    expect(control.payload.caption).toContain('🔗 <a href="https://example.com/lot/7">Details</a>');
    expect(control.payload.reply_markup.inline_keyboard[0][0].text).toBe('Bid $1,400'); // 1375.55 → $50 step
    await admin.press('wiz:cancel');
    expect(lastText()).toBe('Cancelled. Nothing was saved.');
    expect(await prisma.auction.count()).toBe(0);
  });

  it('a stale Skip button from an earlier step does not skip the current one', async () => {
    await admin.text('/new');
    await admin.photo('x');
    await admin.press('wiz:images:done');
    await admin.text('Camera');
    await admin.press('wiz:props:skip');
    // now on starting price; press the old properties Skip again
    await admin.press('wiz:props:skip');
    expect(tg.take().filter((c) => c.method === 'answerCallbackQuery').at(-1)!.payload.text).toMatch(/send text/i);
    await admin.text('100');
    expect(lastText()).toContain('Step 5/7');
  });

  it('/cancel stops the wizard; /new mid-wizard restarts it; commands still work mid-wizard', async () => {
    await admin.text('/new');
    await admin.photo('x');
    await admin.text('/list'); // handled without disturbing the wizard
    expect(lastText()).toBe('No lots yet. Create one with /new.');
    await admin.press('wiz:images:done');
    expect(lastText()).toContain('Step 2/7');

    await admin.text('/new'); // restart
    expect(tg.takeTexts().join('\n')).toContain('Step 1/7');
    await admin.text('Some title'); // we're on photos again, text isn't accepted
    expect(lastText()).toBe('Send at least one photo.');

    await admin.text('/cancel');
    expect(lastText()).toBe('Wizard stopped. Nothing was saved.');
    await admin.text('hello');
    expect(lastText()).toMatch(/Send \/new to create a lot/);
    expect(await prisma.auction.count()).toBe(0);
  });

  it('admin commands: /publish, /list, /cancel <id> with confirmation', async () => {
    const creator = await new UsersService(prisma).upsertFromTelegram({ id: ADMIN_ID, first_name: 'Ada' });
    const input = {
      title: 'Watch', images: [{ fileId: 'f', fileUniqueId: 'u' }], stickerFileId: null, properties: [],
      startPriceCents: 200_00, bidStepPct: 5, durationMinutes: 60, detailsUrl: null, createdByUserId: creator.id,
    };
    const draft = await auctions.create(input, 'draft');
    const other = await auctions.create({ ...input, title: 'Ring' }, 'draft');

    await admin.text(`/publish ${draft.id}`);
    expect(lastText()).toBe(`✅ Lot #${draft.id} is scheduled and will be posted to the group shortly.`);
    await admin.text(`/publish ${draft.id}`);
    expect(lastText()).toBe(`Lot #${draft.id} is scheduled, not a draft.`);
    await admin.text('/publish 999');
    expect(lastText()).toBe('Lot #999 not found.');
    await admin.text('/publish');
    expect(lastText()).toMatch(/^Usage/);

    await admin.text('/list');
    const list = lastText();
    expect(list).toContain(`⏰ <b>#${draft.id}</b> Watch — from $200`);
    expect(list).toContain(`📝 <b>#${other.id}</b> Ring — from $200`);

    await admin.text(`/cancel ${other.id}`);
    const confirm = tg.take().find((c) => c.method === 'sendMessage')!;
    expect(confirm.payload.text).toBe(`Cancel lot #${other.id} “Ring” (draft)?`);
    expect(confirm.payload.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data)).toEqual([
      `adm:cancel:${other.id}`, 'adm:keep',
    ]);
    await admin.press('adm:keep');
    expect((await auctions.findById(other.id))!.status).toBe('draft');

    await admin.press(`adm:cancel:${other.id}`);
    expect(lastText()).toBe(`✖️ Lot #${other.id} cancelled.`);
    const cancelled = (await auctions.findById(other.id))!;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.closedAt).not.toBeNull();

    await admin.press(`adm:cancel:${other.id}`); // double press
    expect(lastText()).toBe('Can’t cancel: the lot is already cancelled.');
    await admin.text(`/cancel ${other.id}`);
    expect(lastText()).toBe(`Lot #${other.id} is already cancelled.`);
  });

  it('non-admins: no admin commands, but /start registers them for DMs', async () => {
    for (const cmd of ['/new', '/list', `/cancel 1`, '/publish 1']) {
      await stranger.text(cmd);
      expect(lastText()).toBe('This command is only for auction admins.');
    }
    await stranger.text('/start');
    expect(lastText()).toMatch(/tap the Bid button/);
    const u = await prisma.user.findUniqueOrThrow({ where: { telegramId: 222_222n } });
    expect(u).toMatchObject({ firstName: 'Sam', username: null, hasStartedBot: true });
    // a non-admin can't drive the wizard or admin buttons
    await stranger.press('adm:cancel:1');
    expect(tg.take().find((c) => c.method === 'answerCallbackQuery')!.payload.text).toBe('This button is no longer active.');
  });

  it('blocking the bot clears has_started_bot', async () => {
    await stranger.text('/start');
    await tg.bot.handleUpdate({
      update_id: 10_000,
      my_chat_member: {
        chat: { id: 222_222, type: 'private', first_name: 'Sam' },
        from: { id: 222_222, is_bot: false, first_name: 'Sam' },
        date: Math.floor(Date.now() / 1000),
        old_chat_member: { status: 'member', user: TEST_BOT_INFO },
        new_chat_member: { status: 'kicked', user: TEST_BOT_INFO, until_date: 0 },
      },
    } as any);
    expect((await prisma.user.findUniqueOrThrow({ where: { telegramId: 222_222n } })).hasStartedBot).toBe(false);
  });
});
