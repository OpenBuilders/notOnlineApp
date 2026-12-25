import { InlineKeyboard } from 'grammy';

export const JOIN_CALLBACK = 'dep:join';
export const YOU_ARE_IN = 'You’re in ✅';

const splitLine = (starsUrl: string) => `Need Stars? Buy them here: ${starsUrl}`;
export const buyStarsKeyboard = (starsUrl: string) => new InlineKeyboard().url('Buy Stars ⭐', starsUrl);

export function introText(amount: number, starsUrl: string): string {
  return [
    '👋 Hi! Auctions run in the group: tap the Bid button under a lot to bid. I’ll message you here if someone outbids you or if you win.',
    '',
    `To bid you need a one-time refundable deposit of <b>${amount} ⭐</b>. It covers all auctions, and you can get it back with /withdraw when no auction is running.`,
    '',
    splitLine(starsUrl),
  ].join('\n');
}

export function depositText(amount: number, starsUrl: string): string {
  return [
    `To bid you need a one-time refundable deposit of <b>${amount} ⭐</b>.`,
    '• It covers all auctions, whether you win or not.',
    '• Get it back with /withdraw when no auction is running and the last sale is completed.',
    '',
    splitLine(starsUrl),
    '',
    'By paying you accept the /terms.',
  ].join('\n');
}

export function termsText(amount: number): string {
  return [
    '<b>Terms</b>',
    '',
    `<b>Deposit.</b> Bidding needs a one-time deposit, currently ${amount} ⭐. It covers all auctions and stays active until you withdraw it. You can lead one live auction at a time.`,
    '',
    '<b>Winning.</b> The deposit isn’t part of the price of the lot. It stays yours. If you don’t complete the purchase, it may be forfeited.',
    '',
    '<b>Refunds.</b> We refund the deposit when you ask for it: /withdraw returns it in full, in Stars. It works when every auction is finished: none is live, and the sale of each lot is completed.',
    '',
    '<b>Refunds through an app store.</b> If your Stars purchase is refunded by the App Store or Google Play and the deposit is taken back, it stops being valid at once: your bids no longer count and you lose the lead.',
    '',
    'Questions about a payment: /paysupport',
  ].join('\n');
}

export function paySupportText(amount: number, starsUrl: string, contact: string): string {
  return [
    '<b>Payment support</b>',
    '',
    `The deposit is ${amount} ⭐. It lets you bid in all auctions and stays active until you withdraw it.`,
    'To get it back, send /withdraw when no auction is running and the last sale is completed. The Stars return to your balance.',
    '',
    `Problem with a payment? Contact ${contact}. Your Telegram ID helps us find it.`,
    '',
    splitLine(starsUrl),
    '',
    'Full rules: /terms',
  ].join('\n');
}
