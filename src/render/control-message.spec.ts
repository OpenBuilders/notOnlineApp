import { LotView, renderBidKeyboard, renderControl, renderControlText } from './control-message';

const base: LotView = {
  title: 'Leica <M3> & lens',
  descriptionHtml: '<b>Leica M3</b>\n<blockquote>1957, <a href="https://example.com">mint</a></blockquote>',
  startPriceCents: 100_00,
  currentPriceCents: 100_00,
  bidStepPct: 5,
  bidCount: 0,
  leader: null,
  endsAt: null,
  durationMinutes: 1440,
};
const now = new Date('2026-11-06T12:00:00Z');

describe('renderControlText', () => {
  it('renders a preview (no bids, not published): the lot text as is, then the auction lines', () => {
    expect(renderControlText(base, now)).toBe(
      [
        '<b>Leica M3</b>',
        '<blockquote>1957, <a href="https://example.com">mint</a></blockquote>',
        '',
        '<tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Starting price: <b>$100</b>',
        '<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> No bids yet',
        '<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Runs for <b>1d</b> after publishing',
      ].join('\n'),
    );
  });

  it('falls back to the escaped title in bold for lots without text', () => {
    expect(renderControlText({ ...base, descriptionHtml: null }, now)).toMatch(/^<b>Leica &lt;M3&gt; &amp; lens<\/b>\n\n/);
  });

  it('renders a live lot with a leader and countdown', () => {
    const text = renderControlText(
      { ...base, currentPriceCents: 115_00, bidCount: 2,
        leader: { username: null, firstName: 'Bob <3' }, endsAt: new Date(now.getTime() + 90 * 60_000) },
      now,
    );
    expect(text).toContain('<tg-emoji emoji-id="5355301713865645841">💰</tg-emoji> Current bid: <b>$115</b>');
    expect(text).toContain('<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Leader: Bob &lt;3 · 2 bids');
    expect(text).toContain('<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Ends in <b>1h 30m</b>');
  });

  it('prefers @username for the leader', () => {
    const text = renderControlText({ ...base, bidCount: 1, leader: { username: 'alice', firstName: 'Alice' } }, now);
    expect(text).toContain('<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Leader: @alice · 1 bid');
  });
});

describe('renderBidKeyboard', () => {
  it('shows the next price (first bid follows the step rule)', () => {
    const kb = renderBidKeyboard(base, 'bid:1:10500');
    expect(kb.inline_keyboard[0][0]).toMatchObject({ text: 'Bid $105', callback_data: 'bid:1:10500' });
  });
});

describe('renderControl by status', () => {
  const live = { ...base, endsAt: new Date(now.getTime() + 2 * 3_600_000) };

  it('live: countdown + Bid button carrying the expected price', () => {
    const r = renderControl(7, 'live', live, now);
    expect(r.text).toContain('<tg-emoji emoji-id="5336854395537629179">⏳</tg-emoji> Ends in <b>2h</b>');
    expect(r.keyboard!.inline_keyboard[0][0]).toMatchObject({ text: 'Bid $105', callback_data: 'bid:7:10500' });
  });

  it('live with bids: next price follows the current bid', () => {
    const r = renderControl(7, 'live', { ...live, currentPriceCents: 105_00, bidCount: 1, leader: { username: 'a', firstName: 'A' } }, now);
    expect(r.keyboard!.inline_keyboard[0][0]).toMatchObject({ text: 'Bid $115', callback_data: 'bid:7:11500' });
  });

  it('closed with a winner: no button, final price and winner', () => {
    const r = renderControl(7, 'closed', { ...live, currentPriceCents: 115_00, bidCount: 2, leader: { username: null, firstName: 'Bob' } }, now);
    expect(r.keyboard).toBeUndefined();
    expect(r.text).toContain('🏁 <b>Sold for $115</b>\n<tg-emoji emoji-id="5336839569310523751">👑</tg-emoji> Winner: Bob · 2 bids');
    expect(r.text).not.toContain('Ends in');
    expect(r.text).toMatch(/^<b>Leica M3<\/b>/); // lot text stays
  });

  it('closed without bids', () => {
    const r = renderControl(7, 'closed', live, now);
    expect(r.keyboard).toBeUndefined();
    expect(r.text).toContain('🏁 <b>Closed without bids</b>');
    expect(r.text).not.toContain('Starting price');
  });

  it('cancelled: no button', () => {
    const r = renderControl(7, 'cancelled', live, now);
    expect(r.keyboard).toBeUndefined();
    expect(r.text).toContain('✖️ <b>Auction cancelled</b>');
    expect(r.text).toMatch(/^<b>Leica M3<\/b>/);
  });
});
