import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Api } from 'grammy';

export type TelegramAuctionImage = {
  fileId: string;
  fileUniqueId: string;
};

export type StoredAuctionImage = {
  key: string;
  sourceUrl: string;
};

export interface AuctionImageStorage {
  upload(
    auctionId: number,
    position: number,
    image: TelegramAuctionImage,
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

const EXTENSION_BY_CONTENT_TYPE = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
]);
const CONTENT_TYPE_BY_EXTENSION = new Map(
  [...EXTENSION_BY_CONTENT_TYPE].map(([contentType, extension]) => [extension, contentType]),
);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20_000;

function imageType(filePath: string, responseContentType: string): { contentType: string; extension: string } | null {
  const extensionFromHeader = EXTENSION_BY_CONTENT_TYPE.get(responseContentType);
  if (extensionFromHeader) return { contentType: responseContentType, extension: extensionFromHeader };

  // Telegram's file endpoint may return application/octet-stream for an otherwise ordinary
  // photo. `getFile` gives us Telegram's trusted filename, so use that as a fallback.
  const extension = filePath.split('.').pop()?.toLowerCase();
  const contentType = extension ? CONTENT_TYPE_BY_EXTENSION.get(extension === 'jpeg' ? 'jpg' : extension) : undefined;
  return contentType && extension ? { contentType, extension: extension === 'jpeg' ? 'jpg' : extension } : null;
}

/** Downloads a Telegram photo and stores the original under a public Spaces URL. */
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
    image: TelegramAuctionImage,
  ): Promise<StoredAuctionImage> {
    try {
      const file = await this.api.getFile(image.fileId);
      if (!file.file_path) throw new Error('Telegram did not return a file path');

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
      const type = imageType(file.file_path, responseContentType);
      if (!type) throw new Error(`Telegram returned an unsupported image type (${responseContentType || 'missing'})`);

      const body = Buffer.from(await downloaded.arrayBuffer());
      if (body.length > MAX_IMAGE_BYTES) throw new Error('Image exceeds the 20 MB limit');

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
