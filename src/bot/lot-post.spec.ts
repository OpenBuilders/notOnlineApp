import { photoSource } from './lot-post';

describe('photoSource', () => {
  it('keeps using the Telegram photo when a public URL also exists', () => {
    expect(photoSource({ sourceUrl: 'https://images.example/lot.jpg', fileId: 'telegram-file-id' })).toBe(
      'telegram-file-id',
    );
  });

  it('uses a public URL for externally created lots without a Telegram photo', () => {
    expect(photoSource({ sourceUrl: 'https://images.example/lot.jpg' })).toBe(
      'https://images.example/lot.jpg',
    );
  });

  it('keeps legacy file-id-only lots publishable', () => {
    expect(photoSource({ fileId: 'telegram-file-id' })).toBe('telegram-file-id');
  });
});
