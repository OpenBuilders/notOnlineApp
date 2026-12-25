import { DepositChange, DepositService } from '../src/deposits/deposit.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { UsersService } from '../src/users/users.service';
import { testPrisma, truncateAll } from './harness/db';

const ALICE = 7_000_000_001; // above 32 bits, like real ids
const by = { actor: 'system', reason: 'test' } as const;
const paid = (charge = 'ch-1'): DepositChange => ({ to: 'active', telegramPaymentChargeId: charge, providerPaymentChargeId: '' });

describe('deposits (integration: state machine)', () => {
  let prisma: PrismaService;
  let deposits: DepositService;

  beforeAll(async () => {
    prisma = testPrisma();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await truncateAll(prisma);
    deposits = new DepositService(prisma);
    await new UsersService(prisma).upsertFromTelegram({ id: ALICE, username: 'Alice_X', first_name: 'Alice' });
  });

  const lot = () => prisma.auction.create({ data: { title: 'Leica', startPriceUsd: 100, currentPriceUsd: 100 } });
  const log = async (id: string) =>
    (await prisma.depositEvent.findMany({ where: { depositId: id }, orderBy: { id: 'asc' } })).map((e) => [e.fromStatus, e.toStatus]);

  it('concurrent joins share one pending deposit; it keeps its original amount', async () => {
    const all = await Promise.all(Array.from({ length: 5 }, () => deposits.getOrCreateOpen(ALICE, 100)));
    expect(new Set(all.map((d) => d.id)).size).toBe(1);
    expect(await deposits.getOrCreateOpen(ALICE, 250)).toMatchObject({ id: all[0].id, amountStars: 100, status: 'pending' });
    expect(await log(all[0].id)).toEqual([[null, 'pending']]);
  });

  it('pay → forfeit stores the data and logs every step; the user can then deposit again', async () => {
    const { id } = await deposits.getOrCreateOpen(ALICE, 100);
    expect(await deposits.transition(id, paid(), by)).toMatchObject({ telegramPaymentChargeId: 'ch-1', paidAt: expect.any(Date) });
    await deposits.transition(id, { to: 'forfeited' }, by);
    expect(await log(id)).toEqual([[null, 'pending'], ['pending', 'active'], ['active', 'forfeited']]);
    expect((await deposits.getOrCreateOpen(ALICE, 100)).id).not.toBe(id);
  });

  it('refund fails, is retried and succeeds', async () => {
    const { id } = await deposits.getOrCreateOpen(ALICE, 100);
    await deposits.transition(id, paid(), by);
    await deposits.transition(id, { to: 'refund_pending' }, by);
    expect(await deposits.transition(id, { to: 'refund_failed', error: 'boom' }, by)).toMatchObject({ refundError: 'boom' });
    expect(await deposits.transition(id, { to: 'refund_pending' }, by)).toMatchObject({ refundAttempts: 0, refundError: null });
    expect(await deposits.transition(id, { to: 'refunded' }, by)).toMatchObject({ status: 'refunded', refundedAt: expect.any(Date) });
  });

  it('rejects an invalid transition, an unknown id and a withdrawal while leading, without logging', async () => {
    const { id } = await deposits.getOrCreateOpen(ALICE, 100);
    await expect(deposits.transition(id, { to: 'refunded' }, by)).rejects.toMatchObject({ reason: 'invalid_transition', from: 'pending' });
    await expect(deposits.transition('nope', { to: 'expired' }, by)).rejects.toMatchObject({ reason: 'not_found' });
    await deposits.transition(id, paid(), by);
    await prisma.deposit.update({ where: { id }, data: { backingAuctionId: (await lot()).id } });
    await expect(deposits.transition(id, { to: 'refund_pending' }, by)).rejects.toMatchObject({ reason: 'backing_lead' });
    await expect(deposits.transition(id, { to: 'forfeited' }, by)).rejects.toMatchObject({ reason: 'backing_lead' });
    expect(await log(id)).toHaveLength(2);
  });

  it('of two concurrent transitions only one wins', async () => {
    const { id } = await deposits.getOrCreateOpen(ALICE, 100);
    const r = await Promise.allSettled([deposits.transition(id, paid(), by), deposits.transition(id, { to: 'expired' }, by)]);
    expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await log(id)).toHaveLength(2);
  });

  it('a caller’s transaction rolls back the status and the log together', async () => {
    const { id } = await deposits.getOrCreateOpen(ALICE, 100);
    await expect(
      prisma.$transaction(async (tx) => {
        await deposits.transition(id, paid(), by, tx);
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect(await deposits.findOpen(ALICE)).toMatchObject({ status: 'pending' });
    expect(await log(id)).toHaveLength(1);
  });

  it('usernames are indexed in lower case and follow profile updates', async () => {
    expect(await prisma.user.count({ where: { usernameLower: 'alice_x' } })).toBe(1);
    await new UsersService(prisma).upsertFromTelegram({ id: ALICE, username: 'NewName', first_name: 'Alice' });
    expect(await prisma.user.count({ where: { usernameLower: 'newname' } })).toBe(1);
  });
});
