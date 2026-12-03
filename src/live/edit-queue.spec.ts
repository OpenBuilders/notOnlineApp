import { GrammyError } from 'grammy';
import { EDIT_PRIORITY, EditQueue } from './edit-queue';

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

function setup(opts: { fail?: (id: number) => unknown } = {}) {
  let now = 1_000_000;
  const edits: number[] = [];
  const q = new EditQueue({
    load: async (id) => ({ id }) as never,
    editor: {
      refresh: async (a: { id: number }) => {
        const e = opts.fail?.(a.id);
        if (e) throw e;
        edits.push(a.id);
      },
    },
    logger: silent,
    now: () => now,
    intervalMs: 1000,
    autoDrain: false,
  });
  return { q, edits, tick: (ms: number) => (now += ms), get now() { return now; } };
}

const tgError = (code: number, description: string, retry_after?: number) =>
  new GrammyError('x', { ok: false, error_code: code, description, parameters: { retry_after } }, 'editMessageText', {});

describe('EditQueue', () => {
  it('coalesces repeated edits of the same lot into one', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) t.q.enqueue(-1, 7, EDIT_PRIORITY.countdown);
    expect(t.q.pendingCount()).toBe(1);
    await t.q.processDue();
    expect(t.edits).toEqual([7]);
  });

  it('rate-limits per chat: one edit per interval', async () => {
    const t = setup();
    [1, 2, 3].forEach((id) => t.q.enqueue(-1, id, EDIT_PRIORITY.countdown));
    await t.q.processDue();
    await t.q.processDue();
    expect(t.edits).toEqual([1]);
    t.tick(999);
    await t.q.processDue();
    expect(t.edits).toEqual([1]);
    t.tick(1);
    await t.q.processDue();
    expect(t.edits).toEqual([1, 2]);
  });

  it('chats have independent budgets', async () => {
    const t = setup();
    t.q.enqueue(-1, 1, EDIT_PRIORITY.countdown);
    t.q.enqueue(-2, 2, EDIT_PRIORITY.countdown);
    await t.q.processDue();
    expect(t.edits.sort()).toEqual([1, 2]);
  });

  it('final > bid > countdown, FIFO within a priority; upgrading keeps the place', async () => {
    const t = setup();
    t.q.enqueue(-1, 1, EDIT_PRIORITY.countdown);
    t.q.enqueue(-1, 2, EDIT_PRIORITY.bid);
    t.q.enqueue(-1, 3, EDIT_PRIORITY.countdown);
    t.q.enqueue(-1, 4, EDIT_PRIORITY.final);
    t.q.enqueue(-1, 5, EDIT_PRIORITY.bid);
    t.q.enqueue(-1, 2, EDIT_PRIORITY.countdown); // lower priority doesn't downgrade
    for (let i = 0; i < 5; i++) {
      await t.q.processDue();
      t.tick(1000);
    }
    expect(t.edits).toEqual([4, 2, 5, 1, 3]);
  });

  it('on 429 waits retry_after and keeps the edit', async () => {
    let limited = true;
    const t = setup({ fail: () => (limited ? tgError(429, 'Too Many Requests: retry after 7', 7) : undefined) });
    t.q.enqueue(-1, 1, EDIT_PRIORITY.bid);
    await t.q.processDue();
    expect(t.edits).toEqual([]);
    expect(t.q.pendingCount(-1)).toBe(1);
    limited = false;
    t.tick(6_999);
    await t.q.processDue();
    expect(t.edits).toEqual([]);
    t.tick(1);
    await t.q.processDue();
    expect(t.edits).toEqual([1]);
  });

  it('other errors drop the edit (no hot retry loop)', async () => {
    const t = setup({ fail: () => tgError(400, 'Bad Request: message to edit not found') });
    t.q.enqueue(-1, 1, EDIT_PRIORITY.countdown);
    await t.q.processDue();
    expect(t.q.pendingCount()).toBe(0);
    expect(t.q.lastEditedAt(1)).toBe(t.now);
  });

  it('records the last edit time per lot', async () => {
    const t = setup();
    expect(t.q.lastEditedAt(9)).toBeUndefined();
    t.q.enqueue(-1, 9, EDIT_PRIORITY.countdown);
    await t.q.processDue();
    expect(t.q.lastEditedAt(9)).toBe(t.now);
  });
});
