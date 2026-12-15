import { randomBidGif, randomFinishedGif } from './gifs';

describe('random gifs', () => {
  it('covers 1…26 for bids and 1…10 for finished auctions', () => {
    expect(randomBidGif(() => 0)).toBe('https://not.ams3.cdn.digitaloceanspaces.com/auction/bid/1.gif');
    expect(randomBidGif(() => 0.9999)).toBe('https://not.ams3.cdn.digitaloceanspaces.com/auction/bid/26.gif');
    expect(randomFinishedGif(() => 0)).toBe('https://not.ams3.cdn.digitaloceanspaces.com/auction/finished/1.gif');
    expect(randomFinishedGif(() => 0.9999)).toBe('https://not.ams3.cdn.digitaloceanspaces.com/auction/finished/10.gif');
  });
});
