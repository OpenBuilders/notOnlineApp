import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Api } from 'grammy';

export const AUCTION_MEDIA_TYPES = ['photo', 'video', 'animation'] as const;
export type AuctionMediaType = (typeof AUCTION_MEDIA_TYPES)[number];

export type TelegramAuctionMedia = {
  fileId: string;
  fileUniqueId: string;
  /** Omitted only by legacy callers; those rows are regular photos. */
  mediaType?: AuctionMediaType;
};

export type StoredAuctionImage = {
  key: string;
  sourceUrl: string;
};

export interface AuctionImageStorage {
  upload(
    auctionId: number,
    position: number,
    media: TelegramAuctionMedia,
  ): Promise<StoredAuctionImage>;
  delete(key: string): Promise<void>;
}

export type SpacesAuctionImageStorageConfig = {
  botToken: string;
  telegramApiRoot?: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  bucket: string;
  cdnBase: string;
};

export class AuctionImageUploadError extends Error {
  constructor(reason = 'Unknown storage error') {
    super(`Could not upload auction image: ${reason}`);
    this.name = 'AuctionImageUploadError';
  }
}

type SupportedFileType = { contentType: string; mediaTypes: readonly AuctionMediaType[]; extension: string };

const FILE_TYPE_BY_CONTENT_TYPE = new Map<string, SupportedFileType>([
  ['image/jpeg', { contentType: 'image/jpeg', mediaTypes: ['photo'], extension: 'jpg' }],
  ['image/png', { contentType: 'image/png', mediaTypes: ['photo'], extension: 'png' }],
  ['image/webp', { contentType: 'image/webp', mediaTypes: ['photo'], extension: 'webp' }],
  ['image/gif', { contentType: 'image/gif', mediaTypes: ['photo', 'animation'], extension: 'gif' }],
  ['video/mp4', { contentType: 'video/mp4', mediaTypes: ['video', 'animation'], extension: 'mp4' }],
]);
const FILE_TYPE_BY_EXTENSION = new Map(
  [...FILE_TYPE_BY_CONTENT_TYPE].map(([, type]) => [type.extension, type]),
);
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20_000;

function mediaFileType(
  filePath: string,
  responseContentType: string,
  expectedMediaType: AuctionMediaType,
): Pick<SupportedFileType, 'contentType' | 'extension'> | null {
  const typeFromHeader = FILE_TYPE_BY_CONTENT_TYPE.get(responseContentType);
  if (typeFromHeader?.mediaTypes.includes(expectedMediaType)) {
    return { contentType: typeFromHeader.contentType, extension: typeFromHeader.extension };
  }

  // Telegram's file endpoint may return application/octet-stream for an otherwise ordinary
  // photo. `getFile` gives us Telegram's trusted filename, so use that as a fallback.
  const extension = filePath.split('.').pop()?.toLowerCase();
  const normalizedExtension = extension === 'jpeg' ? 'jpg' : extension;
  const typeFromExtension = normalizedExtension ? FILE_TYPE_BY_EXTENSION.get(normalizedExtension) : undefined;
  return typeFromExtension?.mediaTypes.includes(expectedMediaType)
    ? { contentType: typeFromExtension.contentType, extension: typeFromExtension.extension }
    : null;
}

/** Downloads Telegram photos, MP4 videos and GIF/MP4 animations under public Spaces URLs. */
export class SpacesAuctionImageStorage implements AuctionImageStorage {
  private readonly client: S3Client;
  private readonly cdnBase: string;
  private readonly telegramApiRoot: string;

  constructor(
    private readonly api: Api,
    private readonly config: SpacesAuctionImageStorageConfig,
  ) {
    this.cdnBase = config.cdnBase.replace(/\/+$/, '');
    this.telegramApiRoot = (config.telegramApiRoot ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.client = new S3Client({
      endpoint: `https://${config.region}.digitaloceanspaces.com`,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async upload(
    auctionId: number,
    position: number,
    media: TelegramAuctionMedia,
  ): Promise<StoredAuctionImage> {
    try {
      const file = await this.api.getFile(media.fileId);
      if (!file.file_path) throw new Error('Telegram did not return a file path');
      if (file.file_size && file.file_size > MAX_MEDIA_BYTES) throw new Error('Media exceeds the 20 MB limit');

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
      let downloaded: Response;
      try {
        const fileUrl = new URL(
          `file/bot${this.config.botToken}/${file.file_path}`,
          `${this.telegramApiRoot}/`,
        );
        downloaded = await fetch(fileUrl, { signal: controller.signal });
      } finally {
        clearTimeout(timeout);
      }
      if (!downloaded.ok) throw new Error(`Telegram file download failed (${downloaded.status})`);

      const responseContentType = (downloaded.headers.get('content-type') ?? '').split(';', 1)[0].toLowerCase();
      const mediaType = media.mediaType ?? 'photo';
      const type = mediaFileType(file.file_path, responseContentType, mediaType);
      if (!type) throw new Error(`Telegram returned an unsupported ${mediaType} type (${responseContentType || 'missing'})`);

      const body = Buffer.from(await downloaded.arrayBuffer());
      if (body.length > MAX_MEDIA_BYTES) throw new Error('Media exceeds the 20 MB limit');

      const key = `auction/images/${auctionId}/${position}.${type.extension}`;
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Body: body,
          ContentType: type.contentType,
          ACL: 'public-read',
        }),
      );
      return { key, sourceUrl: `${this.cdnBase}/${key}` };
    } catch (error) {
      // The reason is logged for operators; the wizard intentionally gives the admin a generic
      // Telegram message and never exposes storage details or credentials.
      const reason = error instanceof Error ? error.message : String(error);
      throw new AuctionImageUploadError(reason.replaceAll(this.config.botToken, '[redacted]'));
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }),
    );
  }
}
