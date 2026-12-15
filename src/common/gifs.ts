/** Animations sent with group notices: one picked at random from a numbered set on the CDN. */
const CDN = 'https://not.ams3.cdn.digitaloceanspaces.com/auction';

const pick = (folder: string, count: number, random: () => number) =>
  `${CDN}/${folder}/${Math.floor(random() * count) + 1}.gif`;

/** New-bid notice: bid/1.gif … bid/26.gif */
export const randomBidGif = (random = Math.random) => pick('bid', 26, random);

/** Auction finished announcement: finished/1.gif … finished/10.gif */
export const randomFinishedGif = (random = Math.random) => pick('finished', 10, random);
