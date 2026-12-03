import { LotView, renderBidKeyboard, renderControl, renderControlText } from './control-message';

const base: LotView = {
  title: 'Leica <M3> & lens',
  properties: [{ key: 'Year', value: '1957' }, { key: 'Condition', value: 'Mint' }],
  detailsUrl: 'https://example.com/lot?id=1&x=2',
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
  it('renders a preview (no bids, not published) and escapes HTML', () => {
    expect(renderControlText(base, now)).toBe(
      [
        '<b>Leica &lt;M3&gt; &amp; lens</b>',
        '',
        '• <b>Year:</b> 1957',
        '• <b>Condition:</b> Mint',
        '',
        '💰 Starting price: <b>$100</b>',
        '👑 No bids yet',
        '⏳ Runs for <b>1d</b> after publishing',
        '🔗 <a href="https://example.com/lot?id=1&amp;x=2">Details</a>',
      ].join('\n'),
    );
  });

  it('renders a live lot with a leader and countdown', () => {
    const text = renderControlText(
      { ...base, properties: [], detailsUrl: null, currentPriceCents: 115_00, bidCount: 2,
        leader: { username: null, firstName: 'Bob <3' }, endsAt: new Date(now.getTime() + 90 * 60_000) },
      now,
    );
    expect(text).toContain('💰 Current bid: <b>$115</b>');
    expect(text).toContain('👑 Leader: Bob &lt;3 · 2 bids');
    expect(text).toContain('⏳ Ends in <b>1h 30m</b>');
    expect(text).not.toContain('Details');
  });

  it('prefers @username for the leader', () => {
    const text = renderControlText({ ...base, bidCount: 1, leader: { username: 'alice', firstName: 'Alice' } }, now);
    expect(text).toContain('👑 Leader: @alice · 1 bid');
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
    expect(r.text).toContain('⏳ Ends in <b>2h</b>');
    expect(r.keyboard!.inline_keyboard[0][0]).toMatchObject({ text: 'Bid $105', callback_data: 'bid:7:10500' });
  });

  it('live with bids: next price follows the current bid', () => {
    const r = renderControl(7, 'live', { ...live, currentPriceCents: 105_00, bidCount: 1, leader: { username: 'a', firstName: 'A' } }, now);
    expect(r.keyboard!.inline_keyboard[0][0]).toMatchObject({ text: 'Bid $115', callback_data: 'bid:7:11500' });
  });

  it('closed with a winner: no button, final price and winner', () => {
    const r = renderControl(7, 'closed', { ...live, currentPriceCents: 115_00, bidCount: 2, leader: { username: null, firstName: 'Bob' } }, now);
    expect(r.keyboard).toBeUndefined();
    expect(r.text).toContain('🏁 <b>Sold for $115</b>\n👑 Winner: Bob · 2 bids');
    expect(r.text).not.toContain('Ends in');
    expect(r.text).toContain('Details'); // link stays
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
    expect(r.text).toMatch(/^<b>Leica &lt;M3&gt; &amp; lens<\/b>/);
  });
});
