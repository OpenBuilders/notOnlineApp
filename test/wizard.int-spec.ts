/* eslint-disable @typescript-eslint/no-explicit-any */
import { AuctionsService } from '../src/auctions/auctions.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuctionImageUploadError, type AuctionImageStorage } from '../src/storage/auction-image-storage';
import { UsersService } from '../src/users/users.service';
import { testPrisma, truncateAll } from './harness/db';
import { FakeTelegram, TEST_BOT_INFO } from './harness/fake-telegram';
import { ADMIN_ID, GROUP, testRuntime } from './harness/runtime';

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
  /** The preview's control message or media caption, with the Bid button. */
  const lotMessage = (calls: { method: string; payload: any }[]) =>
    calls.find((c) => c.payload.reply_markup?.inline_keyboard?.flat().some((b: any) => b.callback_data === 'wiz:preview:bid'))!;

  async function walkToPreview(
    opts: { photos?: string[]; media?: { mediaType: 'photo' | 'video' | 'animation'; fileId: string }[] } = {},
  ) {
    await admin.text('/new');
    expect(tg.takeTexts().join('\n')).toContain('Step 1/5 · Media');
    const media = opts.media ?? (opts.photos ?? ['photo-A', 'photo-B']).map((fileId) => ({ mediaType: 'photo' as const, fileId }));
    for (const item of media) {
      if (item.mediaType === 'animation') await admin.animation(item.fileId);
      else if (item.mediaType === 'video') await admin.video(item.fileId, { media_group_id: 'album-1' });
      else await admin.photo(item.fileId, { media_group_id: 'album-1' });
    }
    if (media.length < 5 && media[0]?.mediaType !== 'animation') await admin.press('wiz:images:done');
    expect(lastText()).toContain('Step 2/5 · Lot text');
    // Bold title, a link and a quote, as an admin would format them in Telegram.
    await admin.text('Leica M3 <1957>\nBy Leitz\nMint & boxed', [
      { type: 'bold', offset: 0, length: 15 },
      { type: 'text_link', offset: 19, length: 5, url: 'https://leitz.example' },
      { type: 'blockquote', offset: 25, length: 12 },
    ]);
    expect(lastText()).toContain('Step 3/5 · Starting price');
    await admin.text('100');
    expect(lastText()).toContain('Step 4/5 · Bid step');
    await admin.press('wiz:step:skip'); // default 5%
    expect(lastText()).toContain('Step 5/5 · Duration');
    await admin.text('2d');
  }

  it('walks the whole wizard, previews the post exactly as the group will see it, saves a draft', async () => {
    await walkToPreview();

    const preview = tg.take();
    const methods = preview.map((c) => c.method);
    expect(methods).not.toContain('sendSticker');
    const album = preview.find((c) => c.method === 'sendMediaGroup')!;
    expect(album.payload.media).toEqual([{ type: 'photo', media: 'photo-A' }, { type: 'photo', media: 'photo-B' }]);
    const control = lotMessage(preview);
    expect(preview.indexOf(control)).toBeGreaterThan(preview.indexOf(album)); // text below the photos
    expect(control.payload.parse_mode).toBe('HTML');
    expect(control.payload.caption ?? control.payload.text).toBe(
      [
        '<b>Leica M3 &lt;1957&gt;</b>',
        'By <a href="https://leitz.example">Leitz</a>',
        '<blockquote>Mint &amp; boxed</blockquote>', '',
        '<tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Starting price: <b>$100</b>', '<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> No bids yet', '<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Runs for <b>2d</b> after publishing',
      ].join('\n'),
    );
    expect(control.payload.reply_markup.inline_keyboard).toEqual([
      [{ text: 'Bid $105', callback_data: 'wiz:preview:bid' }], // first bid follows the step rule
    ]);

    await admin.press('wiz:preview:bid');
    expect(tg.take().find((c) => c.method === 'answerCallbackQuery')!.payload.text).toMatch(/preview/i);

    await admin.press('wiz:draft');
    expect(lastText()).toMatch(/Lot #\d+ saved as a draft/);

    const [lot] = await prisma.auction.findMany({ include: { images: { orderBy: { position: 'asc' } }, createdBy: true } });
    expect(lot).toMatchObject({
      status: 'draft', title: 'Leica M3 <1957>',
      durationMinutes: 2880, startsAt: null, endsAt: null, bidCount: 0, leaderUserId: null,
      description:
        '<b>Leica M3 &lt;1957&gt;</b>\nBy <a href="https://leitz.example">Leitz</a>\n<blockquote>Mint &amp; boxed</blockquote>',
    });
    expect(lot.startPriceUsd.toString()).toBe('100');
    expect(lot.currentPriceUsd.toString()).toBe('100');
    expect(lot.bidStepPct.toString()).toBe('5');
    expect(lot.images.map((i) => [i.position, i.sourceUrl, i.fileId, i.fileUniqueId])).toEqual([
      [0, `https://images.example/spaces/test/auction/${lot.id}/0.jpg`, 'photo-A', 'u-photo-A'],
      [1, `https://images.example/spaces/test/auction/${lot.id}/1.jpg`, 'photo-B', 'u-photo-B'],
    ]);
    expect(lot.createdBy).toMatchObject({ telegramId: BigInt(ADMIN_ID), username: 'ada_admin', hasStartedBot: true });
  });

  it('publish now → scheduled with starts_at; 5 photos auto-advance; no sticker in preview', async () => {
    await walkToPreview({ photos: ['p1', 'p2', 'p3', 'p4', 'p5'] });
    const preview = tg.take();
    expect(preview.some((c) => c.method === 'sendSticker')).toBe(false);
    expect(preview.find((c) => c.method === 'sendMediaGroup')!.payload.media.map((m: any) => m.media)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);

    const before = Date.now();
    await admin.press('wiz:publish');
    expect(lastText()).toMatch(/Lot #\d+ is scheduled/);
    const lot = await prisma.auction.findFirstOrThrow({ include: { images: true } });
    expect(lot.status).toBe('scheduled');
    expect(lot.startsAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(lot.endsAt).toBeNull(); // set by the publisher when it actually posts
    expect(lot.images).toHaveLength(5);
  });

  it('accepts an MP4 video, previews it, and saves its type and public URL', async () => {
    await walkToPreview({ media: [{ mediaType: 'video', fileId: 'clip-A' }] });

    const preview = tg.take();
    const video = preview.find((c) => c.method === 'sendVideo')!;
    expect(video.payload.video).toBe('clip-A');
    expect(video.payload.caption).toContain('Starting price: <b>$100</b>');
    expect(video.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe('wiz:preview:bid');
    await admin.press('wiz:draft');

    const lot = await prisma.auction.findFirstOrThrow({ include: { images: true } });
    expect(lot.images[0]).toMatchObject({
      mediaType: 'video',
      fileId: 'clip-A',
      fileUniqueId: 'u-clip-A',
      sourceUrl: `https://images.example/spaces/test/auction/${lot.id}/0.mp4`,
    });
  });

  it('accepts one Telegram animation, previews it with sendAnimation, and saves its type', async () => {
    await walkToPreview({ media: [{ mediaType: 'animation', fileId: 'gif-A' }] });

    const preview = tg.take();
    const animation = preview.find((c) => c.method === 'sendAnimation')!;
    expect(animation.payload.animation).toBe('gif-A');
    expect(animation.payload.caption).toContain('Starting price: <b>$100</b>');
    expect(animation.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe('wiz:preview:bid');
    await admin.press('wiz:draft');

    const lot = await prisma.auction.findFirstOrThrow({ include: { images: true } });
    expect(lot.images[0]).toMatchObject({
      mediaType: 'animation',
      fileId: 'gif-A',
      fileUniqueId: 'u-gif-A',
      sourceUrl: `https://images.example/spaces/test/auction/${lot.id}/0.gif`,
    });
  });

  it('re-asks on invalid input until it is valid', async () => {
    await admin.text('/new');
    await admin.press('wiz:images:done'); // no photos yet → nudged, stays on step 1
    expect(tg.take().find((c) => c.method === 'answerCallbackQuery')!.payload.text).toBe('Send at least one photo, MP4 video or GIF/animation.');
    await admin.document('image/jpeg');
    expect(lastText()).toMatch(/photo, MP4 video or GIF\/animation, not as a file/);
    await admin.photo('x');
    await admin.press('wiz:images:done');
    await admin.text('   '.padEnd(3)); // whitespace-only text
    expect(lastText()).toMatch(/can’t be empty/);
    await admin.text('x'.repeat(851));
    expect(lastText()).toMatch(/too long/);
    await admin.text('Camera');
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
    const calls = tg.take();
    const photo = calls.find((c) => c.method === 'sendPhoto')!;
    expect(photo.payload.photo).toBe('x'); // one photo: no album or separate control message
    const control = lotMessage(calls);
    expect(control).toBe(photo);
    expect(control.payload.caption).toContain('<tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Starting price: <b>$1,250.50</b>');
    expect(control.payload.caption).toContain('<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Runs for <b>1h 30m</b>');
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
    await admin.text('100');
    await admin.press('wiz:step:skip');
    // now on duration; press the old bid-step Skip again
    await admin.press('wiz:step:skip');
    expect(tg.take().filter((c) => c.method === 'answerCallbackQuery').at(-1)!.payload.text).toMatch(/send text/i);
    expect(await prisma.auction.count()).toBe(0);
    await admin.text('2h');
    expect(lastText()).toMatch(/Publish it now/);
  });

  it('/cancel stops the wizard; /new mid-wizard restarts it; commands still work mid-wizard', async () => {
    await admin.text('/new');
    await admin.photo('x');
    await admin.text('/list'); // handled without disturbing the wizard
    expect(lastText()).toBe('No lots yet. Create one with /new.');
    await admin.press('wiz:images:done');
    expect(lastText()).toContain('Step 2/5');

    await admin.text('/new'); // restart
    expect(tg.takeTexts().join('\n')).toContain('Step 1/5');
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
      title: 'Watch', descriptionHtml: '<b>Watch</b>', images: [{ sourceUrl: 'https://images.example/watch.jpg' }],
      startPriceCents: 200_00, bidStepPct: 5, durationMinutes: 60, createdByUserId: creator.id,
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

  it('reports a Spaces upload failure in Telegram and removes the incomplete lot', async () => {
    const failingStorage: AuctionImageStorage = {
      upload: async () => {
        throw new AuctionImageUploadError();
      },
      delete: async () => undefined,
    };
    await truncateAll(prisma);
    ({ tg, rt: { auctions } } = testRuntime(prisma, { imageStorage: failingStorage }));
    admin = tg.user(ADMIN_ID, 'Ada', 'ada_admin');

    await walkToPreview({ photos: ['will-fail'] });
    await admin.press('wiz:draft');

    expect(lastText()).toBe('⚠️ Couldn’t upload the photos to image storage. The lot was not saved. Please try again.');
    expect(await prisma.auction.count()).toBe(0);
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

  it('deletes join / leave messages in the auction group only', async () => {
    const joined = await stranger.memberEvent(GROUP, 'join');
    const left = await stranger.memberEvent(GROUP, 'leave');
    await stranger.memberEvent(-100_999, 'join'); // some other group: left alone
    expect(tg.take().filter((c) => c.method === 'deleteMessage').map((c) => c.payload)).toEqual([
      { chat_id: GROUP, message_id: joined },
      { chat_id: GROUP, message_id: left },
    ]);
  });

  it('a failed delete (bot lacks the right) is swallowed', async () => {
    tg.onCall = (c) => (c.method === 'deleteMessage' ? { error_code: 400, description: 'Bad Request: message can\'t be deleted' } : undefined);
    await expect(stranger.memberEvent(GROUP, 'join')).resolves.toEqual(expect.any(Number));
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
