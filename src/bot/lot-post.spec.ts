import { mediaSource } from './lot-post';

describe('mediaSource', () => {
  it('keeps using the Telegram photo when a public URL also exists', () => {
    expect(mediaSource({ sourceUrl: 'https://images.example/lot.jpg', fileId: 'telegram-file-id' })).toBe(
      'telegram-file-id',
    );
  });

  it('uses a public URL for externally created lots without a Telegram photo', () => {
    expect(mediaSource({ sourceUrl: 'https://images.example/lot.jpg' })).toBe(
      'https://images.example/lot.jpg',
    );
  });

  it('keeps legacy file-id-only lots publishable', () => {
    expect(mediaSource({ fileId: 'telegram-file-id' })).toBe('telegram-file-id');
  });

  it('uses a public URL for a video as well', () => {
    expect(mediaSource({ mediaType: 'video', sourceUrl: 'https://images.example/lot.mp4' })).toBe(
      'https://images.example/lot.mp4',
    );
  });
});
