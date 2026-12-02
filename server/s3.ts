import fs from 'node:fs';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import {
  validateS3BucketName,
  validateS3EndpointUrl,
  validateS3Region,
} from './security.ts';

export interface S3ConfigInput {
  bucket?: string;
  endpoint?: string;
  region?: string;
  forcePathStyle?: boolean;
}

export interface S3CredentialsStatus {
  configured: boolean;
  accessKeyMasked: string | null;
  envBucket: string;
  envEndpoint: string;
  envRegion: string;
  envForcePathStyle: boolean;
}

function getEnvAccessKey(): string {
  return (process.env.S3_ACCESS_KEY || process.env.AWS_ACCESS_KEY_ID || '').trim();
}

function getEnvSecretKey(): string {
  return (process.env.S3_SECRET_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
}

export function getS3CredentialsStatus(): S3CredentialsStatus {
  const accessKey = getEnvAccessKey();
  const secretKey = getEnvSecretKey();
  const configured = Boolean(accessKey && secretKey);
  const accessKeyMasked =
    accessKey.length > 8
      ? `${accessKey.slice(0, 4)}...${accessKey.slice(-4)}`
      : accessKey
      ? '****'
      : null;

  return {
    configured,
    accessKeyMasked,
    envBucket: (process.env.S3_BUCKET || '').trim(),
    envEndpoint: (process.env.S3_ENDPOINT || '').trim(),
    envRegion: (process.env.S3_REGION || 'ru-central1').trim() || 'ru-central1',
    envForcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
  };
}

export function resolveEffectiveS3Config(cfg?: S3ConfigInput): {
  bucket: string;
  endpoint: string;
  region: string;
  forcePathStyle: boolean;
} {
  const env = getS3CredentialsStatus();
  const rawBucket = (cfg?.bucket ?? env.envBucket).trim();
  const rawEndpoint = (cfg?.endpoint ?? env.envEndpoint).trim();
  const rawRegion = (cfg?.region ?? env.envRegion).trim() || 'ru-central1';

  const bucket = validateS3BucketName(rawBucket);
  const endpoint = validateS3EndpointUrl(rawEndpoint);
  const region = validateS3Region(rawRegion);
  const forcePathStyle =
    cfg?.forcePathStyle !== undefined ? Boolean(cfg.forcePathStyle) : env.envForcePathStyle;

  return { bucket, endpoint, region, forcePathStyle };
}

export function createS3Client(cfg?: S3ConfigInput): {
  client: S3Client;
  bucket: string;
  endpoint: string;
  region: string;
  forcePathStyle: boolean;
} {
  const accessKeyId = getEnvAccessKey();
  const secretAccessKey = getEnvSecretKey();

  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      'Ключи S3 (S3_ACCESS_KEY и S3_SECRET_KEY) не заданы в переменных окружения сервера (.env).'
    );
  }

  const effective = resolveEffectiveS3Config(cfg);
  if (!effective.bucket) {
    throw new Error('Укажите имя S3 Bucket в настройках.');
  }
  if (!effective.endpoint) {
    throw new Error('Укажите S3 Endpoint URL в настройках (например, https://storage.yandexcloud.net).');
  }

  const client = new S3Client({
    region: effective.region,
    endpoint: effective.endpoint,
    forcePathStyle: effective.forcePathStyle,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });

  return {
    client,
    bucket: effective.bucket,
    endpoint: effective.endpoint,
    region: effective.region,
    forcePathStyle: effective.forcePathStyle,
  };
}

export async function testS3Connection(cfg?: S3ConfigInput): Promise<{
  ok: boolean;
  bucket: string;
  endpoint: string;
  region: string;
  message: string;
}> {
  const { client, bucket, endpoint, region } = createS3Client(cfg);

  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
    return {
      ok: true,
      bucket,
      endpoint,
      region,
      message: `Подключение к бакету "${bucket}" (${endpoint}) успешно проверено.`,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Неизвестная ошибка S3';
    const errName = (err as { name?: string })?.name || '';
    if (errName === 'InvalidAccessKeyId' || rawMsg.includes('InvalidAccessKeyId')) {
      throw new Error('Неверный S3_ACCESS_KEY (InvalidAccessKeyId).');
    }
    if (errName === 'SignatureDoesNotMatch' || rawMsg.includes('SignatureDoesNotMatch')) {
      throw new Error('Неверный S3_SECRET_KEY или несовпадение подписи (SignatureDoesNotMatch).');
    }
    if (errName === 'NoSuchBucket' || errName === 'NotFound' || rawMsg.includes('404')) {
      throw new Error(`Бакет "${bucket}" не найден на ${endpoint}. Проверьте имя и регион.`);
    }
    if (errName === 'AccessDenied' || rawMsg.includes('403')) {
      throw new Error(`Доступ к бакету "${bucket}" запрещён (403 AccessDenied). Проверьте права ключа.`);
    }
    throw new Error(`Ошибка подключения к S3: ${rawMsg.slice(0, 220)}`);
  } finally {
    client.destroy();
  }
}

export async function uploadFileToS3(
  cfg: S3ConfigInput,
  localFilePath: string,
  key: string,
  contentType = 'video/mp4'
): Promise<void> {
  const { client, bucket } = createS3Client(cfg);
  try {
    const stream = fs.createReadStream(localFilePath);
    const uploader = new Upload({
      client,
      params: {
        Bucket: bucket,
        Key: key,
        Body: stream,
        ContentType: contentType,
      },
      partSize: 16 * 1024 * 1024,
      queueSize: 3,
    });
    await uploader.done();
  } finally {
    client.destroy();
  }
}

export async function headS3Object(
  cfg: S3ConfigInput,
  key: string
): Promise<{ exists: boolean; sizeBytes: number; contentType?: string }> {
  const { client, bucket } = createS3Client(cfg);
  try {
    const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return {
      exists: true,
      sizeBytes: Number(res.ContentLength || 0),
      contentType: res.ContentType,
    };
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    const errName = (err as { name?: string })?.name || '';
    if (status === 404 || errName === 'NotFound' || errName === 'NoSuchKey') {
      return { exists: false, sizeBytes: 0 };
    }
    throw err;
  } finally {
    client.destroy();
  }
}

export async function getS3ObjectStream(
  cfg: S3ConfigInput,
  key: string,
  rangeHeader?: string
): Promise<{
  body: Readable;
  contentLength: number;
  contentRange?: string;
  contentType?: string;
}> {
  const { client, bucket } = createS3Client(cfg);
  const res = await client.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: rangeHeader,
    })
  );

  if (!res.Body) {
    client.destroy();
    throw new Error('S3 вернул пустой поток данных.');
  }

  const body =
    res.Body instanceof Readable
      ? res.Body
      : Readable.fromWeb(res.Body.transformToWebStream() as unknown as import('node:stream/web').ReadableStream);

  body.once('close', () => client.destroy());
  body.once('error', () => client.destroy());

  return {
    body,
    contentLength: Number(res.ContentLength || 0),
    contentRange: res.ContentRange,
    contentType: res.ContentType,
  };
}

export async function readS3ObjectRange(
  cfg: S3ConfigInput,
  key: string,
  start: number,
  end: number
): Promise<Buffer> {
  const { client, bucket } = createS3Client(cfg);
  try {
    const res = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=${start}-${end}`,
      })
    );
    if (!res.Body) {
      throw new Error('S3 вернул пустой фрагмент файла.');
    }
    const bytes = await res.Body.transformToByteArray();
    return Buffer.from(bytes);
  } finally {
    client.destroy();
  }
}

export async function deleteS3Object(cfg: S3ConfigInput, key: string): Promise<void> {
  const { client, bucket } = createS3Client(cfg);
  try {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } finally {
    client.destroy();
  }
}
