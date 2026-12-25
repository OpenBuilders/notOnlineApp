/* eslint-disable @typescript-eslint/no-explicit-any */
import { AuctionsService, NewAuctionInput } from '../src/auctions/auctions.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { ControlMessageEditor } from '../src/publishing/control-message.editor';
import { EditQueue } from '../src/live/edit-queue';
import { Publisher, STALE_CLAIM_MS } from '../src/publishing/publisher';
import { UsersService } from '../src/users/users.service';
import { NOTHING_LIVE_REPLIES } from '../src/bot/bot.handlers';
import { testPrisma, truncateAll } from './harness/db';
import { FakeTelegram } from './harness/fake-telegram';
import { ADMIN_ID, GROUP, testRuntime } from './harness/runtime';

const ADMIN_2 = 333_333;
const MIN = 60_000;

const JOIN_ROW = [{ text: 'Join to bid', url: 'https://t.me/test_auction_bot?start=join' }];

describe('publishing (integration: MySQL + fake Telegram)', () => {
  let prisma: PrismaService;
  let auctions: AuctionsService;
  let tg: FakeTelegram;
  let publisher: Publisher;
  let editQueue: EditQueue;
  let controlMessages: ControlMessageEditor;
  let nowMs: number;
  let creatorId: number;

  beforeAll(async () => {
    prisma = testPrisma();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    await truncateAll(prisma);
    nowMs = Math.floor(Date.now() / 1000) * 1000;
    ({ tg, rt: { auctions, publisher, editQueue, controlMessages } } = testRuntime(prisma, { adminIds: [ADMIN_ID, ADMIN_2], now: () => new Date(nowMs) }));
    creatorId = (await new UsersService(prisma).upsertFromTelegram({ id: ADMIN_ID, first_name: 'Ada' })).id;
  });

  const wizardLot = (over: Partial<NewAuctionInput> = {}): NewAuctionInput => ({
    title: 'Leica M3', images: [{ fileId: 'ph-1', fileUniqueId: 'u1' }, { fileId: 'ph-2', fileUniqueId: 'u2' }],
    descriptionHtml: '<b>Leica M3</b>\n<i>Year:</i> 1957 · <a href="https://example.com/1">details</a>',
    startPriceCents: 100_00, bidStepPct: 5, durationMinutes: 24 * 60, createdByUserId: creatorId, ...over,
  });
  const publishNow = (over: Partial<NewAuctionInput> = {}) => auctions.create(wizardLot(over), 'publish', new Date(nowMs));
  const dmsTo = (id: number) => tg.callsTo('sendMessage', id).map((c) => c.payload.text as string);

  /** The lot message (text + buttons) posted to the group. */
  const groupPosts = () => tg.callsTo('sendMessage', GROUP);

  it('posts the photos as an album, then the lot text with the Bid button, and goes live', async () => {
    const lot = await publishNow();
    expect(await publisher.runOnce()).toBe(1);

    const toGroup = tg.calls.filter((c) => c.payload.chat_id === GROUP);
    expect(toGroup.map((c) => c.method)).toEqual(['sendMediaGroup', 'sendMessage']);
    expect(toGroup[0].payload.media).toEqual([{ type: 'photo', media: 'ph-1' }, { type: 'photo', media: 'ph-2' }]);
    const post = toGroup[1].payload;
    expect(post.parse_mode).toBe('HTML');
    expect(post.link_preview_options).toEqual({ is_disabled: true });
    expect(post.text).toBe(
      ['<b>Leica M3</b>', '<i>Year:</i> 1957 · <a href="https://example.com/1">details</a>', '', '<tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Starting price: <b>$100</b>', '<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> No bids yet',
        '<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Ends in <b>1d</b>'].join('\n'),
    );
    expect(post.reply_markup.inline_keyboard).toEqual([[{ text: 'Bid $105', callback_data: `bid:${lot.id}:10500` }], JOIN_ROW]);

    const live = await prisma.auction.findUniqueOrThrow({ where: { id: lot.id } });
    expect(live).toMatchObject({ status: 'live', chatId: BigInt(GROUP), extensionCount: 0 });
    expect(live.endsAt!.getTime()).toBe(nowMs + 24 * 60 * MIN);
    expect(live.publishedAt!.getTime()).toBe(nowMs);
    expect(live.controlMessageId).toEqual(expect.any(Number));

    // Only the creator is told, with a link to the post
    expect(dmsTo(ADMIN_ID)).toEqual([
      `🟢 Lot #${lot.id} “Leica M3” is live in the group — ends in 1d.\nhttps://t.me/c/1234567890/${live.controlMessageId}`,
    ]);
    expect(dmsTo(ADMIN_2)).toEqual([]);

    // Exactly once
    expect(await publisher.runOnce()).toBe(0);
    expect(tg.callsTo('sendMediaGroup', GROUP)).toHaveLength(1);
    expect(groupPosts()).toHaveLength(1);
  });

  it('a single photo keeps the lot text and Bid button in its caption', async () => {
    const lot = await publishNow({ images: [{ fileId: 'ph-1', fileUniqueId: 'u1' }] });
    await publisher.runOnce();
    const toGroup = tg.calls.filter((c) => c.payload.chat_id === GROUP);
    expect(toGroup.map((c) => c.method)).toEqual(['sendPhoto']);
    expect(toGroup[0].payload).toMatchObject({
      chat_id: GROUP,
      photo: 'ph-1',
      parse_mode: 'HTML',
      caption: expect.stringContaining('Starting price: <b>$100</b>'),
      reply_markup: { inline_keyboard: [[{ text: 'Bid $105', callback_data: `bid:${lot.id}:10500` }], JOIN_ROW] },
    });
  });

  it('updates a single-media lot through its caption when cancelled', async () => {
    const lot = await publishNow({ images: [{ fileId: 'ph-1', fileUniqueId: 'u1' }] });
    await publisher.runOnce();
    const live = (await auctions.findById(lot.id))!;
    expect(live.controlMessageFormat).toBe('caption');

    const admin = tg.user(ADMIN_ID, 'Ada');
    await admin.text(`/cancel ${lot.id}`);
    await admin.press(`adm:cancel:${lot.id}`);

    const [edit] = tg.callsTo('editMessageCaption', GROUP);
    expect(edit.payload).toMatchObject({ message_id: live.controlMessageId, parse_mode: 'HTML' });
    expect(edit.payload.caption).toContain('✖️ <b>Auction cancelled</b>');
    expect(edit.payload.reply_markup).toBeUndefined();
  });

  it('posts photos and videos together in one Telegram album', async () => {
    await publishNow({
      images: [
        { fileId: 'ph-1', fileUniqueId: 'u1', mediaType: 'photo' },
        { fileId: 'video-1', fileUniqueId: 'uv1', mediaType: 'video' },
      ],
    });
    await publisher.runOnce();

    const toGroup = tg.calls.filter((c) => c.payload.chat_id === GROUP);
    expect(toGroup.map((c) => c.method)).toEqual(['sendMediaGroup', 'sendMessage']);
    expect(toGroup[0].payload.media).toEqual([
      { type: 'photo', media: 'ph-1' },
      { type: 'video', media: 'video-1' },
    ]);
  });

  it('posts a single video with sendVideo and caches its Telegram file id', async () => {
    const lot = await publishNow({
      images: [{ sourceUrl: 'https://cdn.example.com/clip.mp4', mediaType: 'video' }],
    });
    await publisher.runOnce();

    const video = tg.callsTo('sendVideo', GROUP)[0].payload;
    expect(video.video).toBe('https://cdn.example.com/clip.mp4');
    expect(video.caption).toContain('Starting price: <b>$100</b>');
    expect(video.reply_markup.inline_keyboard[0][0].callback_data).toBe(`bid:${lot.id}:10500`);
    const a = await prisma.auction.findUniqueOrThrow({ where: { id: lot.id }, include: { images: true } });
    expect(a.images[0]).toMatchObject({
      mediaType: 'video',
      fileId: expect.stringMatching(/^tg-video-/),
      sourceUrl: 'https://cdn.example.com/clip.mp4',
    });
  });

  it('posts a single animation with sendAnimation and caches its Telegram file id', async () => {
    const lot = await publishNow({
      images: [{ sourceUrl: 'https://cdn.example.com/spin.gif', mediaType: 'animation' }],
    });
    await publisher.runOnce();

    const animation = tg.callsTo('sendAnimation', GROUP)[0].payload;
    expect(animation.animation).toBe('https://cdn.example.com/spin.gif');
    expect(animation.caption).toContain('Starting price: <b>$100</b>');
    expect(animation.reply_markup.inline_keyboard[0][0].callback_data).toBe(`bid:${lot.id}:10500`);
    const a = await prisma.auction.findUniqueOrThrow({ where: { id: lot.id }, include: { images: true } });
    expect(a.images[0]).toMatchObject({
      mediaType: 'animation',
      fileId: expect.stringMatching(/^tg-animation-/),
      sourceUrl: 'https://cdn.example.com/spin.gif',
    });
  });

  it('a mention of the bot in the group gets a random "nothing live" reply only while nothing is live', async () => {
    const bob = tg.user(444_444, 'Bob');
    const mention = (text: string, at = text.indexOf('@'), len = 'test_auction_bot'.length + 1) =>
      bob.textInGroup(GROUP, text, [{ type: 'mention', offset: at, length: len }]);
    const replies = () => tg.take().filter((c) => c.method === 'sendMessage' && c.payload.chat_id === GROUP);

    tg.take();
    await mention('hey @Test_Auction_Bot anything?');
    const [r] = replies();
    expect(NOTHING_LIVE_REPLIES).toContain(r.payload.text);
    expect(r.payload.reply_parameters).toMatchObject({ message_id: expect.any(Number) });

    await bob.textInGroup(GROUP, 'no mention here');
    await mention('ask @someone_else', 4, 13);
    expect(replies()).toEqual([]);

    await publishNow();
    await publisher.runOnce();
    tg.take();
    await mention('@test_auction_bot ?');
    expect(replies()).toEqual([]); // something is live: ignored
  });

  it('old ◀ / ▶ photo buttons are answered as inactive', async () => {
    const lot = await publishNow();
    await publisher.runOnce();
    const msgId = (await auctions.findById(lot.id))!.controlMessageId!;
    const bob = tg.user(444_444, 'Bob');
    expect((await bob.pressInGroup(GROUP, msgId, `pic:${lot.id}:1`))!.text).toBe('This button is no longer active.');
    expect(tg.unansweredCallbacks()).toEqual([]);
  });

  it('waits for starts_at', async () => {
    const lot = await auctions.create(wizardLot(), 'publish', new Date(nowMs + 10 * MIN));
    expect(await publisher.runOnce()).toBe(0);
    nowMs += 10 * MIN;
    expect(await publisher.runOnce()).toBe(1);
    expect((await auctions.findById(lot.id))!.status).toBe('live');
  });

  it('a lot inserted straight into the DB: image by URL, own ends_at kept, all admins told', async () => {
    const ends = new Date(nowMs + 3 * 60 * MIN);
    await prisma.$executeRaw`
      INSERT INTO auctions (id, status, title, start_price_usd, current_price_usd, starts_at, ends_at)
      VALUES (500, 'scheduled', 'Direct lot', 50, 50, ${new Date(nowMs - MIN)}, ${ends})`;
    await prisma.$executeRaw`INSERT INTO auction_images (auction_id, position, source_url) VALUES (500, 0, 'https://cdn.example.com/a.jpg')`;

    expect(await publisher.runOnce()).toBe(1);
    expect(tg.callsTo('sendPhoto', GROUP)[0].payload.photo).toBe('https://cdn.example.com/a.jpg');
    const a = await prisma.auction.findUniqueOrThrow({ where: { id: 500 }, include: { images: true } });
    expect(a.status).toBe('live');
    expect(a.endsAt!.getTime()).toBe(ends.getTime());
    expect(a.images[0]).toMatchObject({ fileId: expect.stringMatching(/^tg-file-/), sourceUrl: 'https://cdn.example.com/a.jpg' });
    expect(tg.callsTo('sendPhoto', GROUP)[0].payload.caption).toContain('<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Ends in <b>3h</b>');
    expect(dmsTo(ADMIN_ID)).toHaveLength(1);
    expect(dmsTo(ADMIN_2)).toHaveLength(1);
  });

  it.each([
    ['ends_at already passed', 'ends_at', /has already passed/],
    ['no images', 'images', /it has no images/],
  ])('refuses to publish a lot with %s: cancels it and tells the admins', async (_n, kind, msg) => {
    const ends = kind === 'ends_at' ? new Date(nowMs - MIN) : new Date(nowMs + 60 * MIN);
    await prisma.$executeRaw`
      INSERT INTO auctions (id, status, title, start_price_usd, current_price_usd, starts_at, ends_at)
      VALUES (600, 'scheduled', 'Broken', 50, 50, ${new Date(nowMs - 2 * 60 * MIN)}, ${ends})`;
    if (kind !== 'images') {
      await prisma.$executeRaw`INSERT INTO auction_images (auction_id, position, file_id) VALUES (600, 0, 'x')`;
    }
    expect(await publisher.runOnce()).toBe(0);
    expect(tg.calls.filter((c) => c.payload.chat_id === GROUP)).toEqual([]);
    const a = await prisma.auction.findUniqueOrThrow({ where: { id: 600 } });
    expect(a).toMatchObject({ status: 'cancelled', publishedAt: null });
    expect(dmsTo(ADMIN_ID)[0]).toMatch(msg);
    expect(dmsTo(ADMIN_2)[0]).toMatch(msg);
  });

  it('refuses a directly-created lot that mixes an animation with other media', async () => {
    await prisma.$executeRaw`
      INSERT INTO auctions (id, status, title, start_price_usd, current_price_usd, starts_at)
      VALUES (601, 'scheduled', 'Broken animation', 50, 50, ${new Date(nowMs - 2 * MIN)})`;
    await prisma.$executeRaw`
      INSERT INTO auction_images (auction_id, position, media_type, file_id) VALUES
        (601, 0, 'animation', 'gif-1'),
        (601, 1, 'photo', 'photo-1')`;

    expect(await publisher.runOnce()).toBe(0);
    expect(tg.calls.filter((c) => c.payload.chat_id === GROUP)).toEqual([]);
    expect((await prisma.auction.findUniqueOrThrow({ where: { id: 601 } })).status).toBe('cancelled');
    expect(dmsTo(ADMIN_ID)[0]).toMatch(/animation must be the only media item/);
    expect(dmsTo(ADMIN_2)[0]).toMatch(/animation must be the only media item/);
  });

  it('a failed post is retried with backoff; the admin is told once', async () => {
    const lot = await publishNow();
    let fail = true;
    tg.onCall = (c) =>
      fail && c.method === 'sendMediaGroup' && c.payload.chat_id === GROUP
        ? { error_code: 403, description: 'Forbidden: bot is not a member of the supergroup chat' }
        : undefined;

    expect(await publisher.runOnce()).toBe(0);
    expect(tg.callsTo('sendMediaGroup', GROUP)).toHaveLength(1);
    expect(tg.callsTo('deleteMessages', GROUP)).toHaveLength(0); // nothing got posted
    let a = (await auctions.findById(lot.id))!;
    expect(a).toMatchObject({ status: 'scheduled', publishedAt: null, controlMessageId: null });
    expect(dmsTo(ADMIN_ID)).toEqual([
      `⚠️ Couldn’t post lot #${lot.id} “Leica M3” to the group (403: Forbidden: bot is not a member of the supergroup chat). ` +
        'Check that the bot is an admin there. I’ll keep retrying.',
    ]);

    expect(await publisher.runOnce()).toBe(0); // within backoff: not even attempted
    expect(tg.callsTo('sendMediaGroup', GROUP)).toHaveLength(1);

    nowMs += 31_000; // first backoff is 30s
    expect(await publisher.runOnce()).toBe(0);
    expect(tg.callsTo('sendMediaGroup', GROUP)).toHaveLength(2);
    expect(dmsTo(ADMIN_ID)).toHaveLength(1); // not re-notified

    fail = false;
    nowMs += 61_000; // second backoff is 60s
    expect(await publisher.runOnce()).toBe(1);
    a = (await auctions.findById(lot.id))!;
    expect(a.status).toBe('live');
    expect(dmsTo(ADMIN_ID)).toHaveLength(2); // + "is live"
  });

  it('if the lot text fails after the album went out, the album is removed and the lot retried', async () => {
    const lot = await publishNow();
    let fail = true;
    tg.onCall = (c) =>
      fail && c.method === 'sendMessage' && c.payload.chat_id === GROUP
        ? { error_code: 400, description: 'Bad Request: something broke' }
        : undefined;
    expect(await publisher.runOnce()).toBe(0);
    const album = tg.callsTo('sendMediaGroup', GROUP);
    expect(album).toHaveLength(1);
    const del = tg.callsTo('deleteMessages', GROUP);
    expect(del).toHaveLength(1);
    expect(del[0].payload.message_ids).toHaveLength(2);
    expect((await auctions.findById(lot.id))!).toMatchObject({ status: 'scheduled', publishedAt: null, controlMessageId: null });

    fail = false;
    nowMs += 31_000;
    expect(await publisher.runOnce()).toBe(1);
  });

  it('honours Telegram retry_after (429)', async () => {
    await publishNow();
    let fail = true;
    tg.onCall = (c) =>
      fail && c.payload.chat_id === GROUP
        ? { error_code: 429, description: 'Too Many Requests: retry after 120', parameters: { retry_after: 120 } }
        : undefined;
    await publisher.runOnce();
    nowMs += 60_000; // past the 30s backoff, but not past retry_after
    await publisher.runOnce();
    expect(tg.callsTo('sendMediaGroup', GROUP)).toHaveLength(1);
    fail = false;
    nowMs += 61_000;
    expect(await publisher.runOnce()).toBe(1);
  });

  it('a lot cancelled while it is being posted is taken down', async () => {
    const lot = await publishNow();
    tg.onCall = async (c) => {
      if (c.method === 'sendMessage' && c.payload.chat_id === GROUP) await auctions.cancel(lot.id);
    };
    expect(await publisher.runOnce()).toBe(0);
    expect((await auctions.findById(lot.id))!.status).toBe('cancelled');
    const del = tg.callsTo('deleteMessages', GROUP);
    expect(del).toHaveLength(1);
    expect(del[0].payload.message_ids).toHaveLength(3); // both photos + the lot text
    expect(dmsTo(ADMIN_ID)).toEqual([]);
  });

  it('recovers a claim left behind by a crash', async () => {
    const lot = await publishNow();
    await prisma.auction.update({ where: { id: lot.id }, data: { publishedAt: new Date(nowMs - STALE_CLAIM_MS - 1000) } });
    expect(await publisher.runOnce()).toBe(1);
    expect((await auctions.findById(lot.id))!.status).toBe('live');
  });

  it('/cancel on a live lot marks the group post cancelled and removes the Bid button', async () => {
    const lot = await publishNow();
    await publisher.runOnce();
    const live = (await auctions.findById(lot.id))!;
    const admin = tg.user(ADMIN_ID, 'Ada');
    await admin.text(`/cancel ${lot.id}`);
    await admin.press(`adm:cancel:${lot.id}`);

    const edit = tg.callsTo('editMessageText', GROUP);
    expect(edit).toHaveLength(1);
    expect(edit[0].payload).toMatchObject({ message_id: live.controlMessageId, parse_mode: 'HTML' });
    expect(edit[0].payload.text).toContain('✖️ <b>Auction cancelled</b>');
    expect(edit[0].payload.reply_markup).toBeUndefined(); // Bid button gone
    expect(dmsTo(ADMIN_ID).at(-1)).toBe(`✖️ Lot #${lot.id} cancelled. The group post now shows it as cancelled.`);
    expect(tg.unansweredCallbacks()).toEqual([]);
  });

  it('editing ignores "message is not modified"', async () => {
    const lot = await publishNow();
    await publisher.runOnce();
    tg.onCall = (c) =>
      c.method === 'editMessageText'
        ? { error_code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' }
        : undefined;
    const editor = new ControlMessageEditor(tg.bot.api, () => new Date(nowMs));
    await expect(editor.refresh((await auctions.findById(lot.id))!)).resolves.toBeUndefined();
    tg.onCall = (c) => (c.method === 'editMessageText' ? { error_code: 400, description: 'Bad Request: message to edit not found' } : undefined);
    await expect(editor.refresh((await auctions.findById(lot.id))!)).rejects.toThrow(/message to edit not found/);
  });
});
