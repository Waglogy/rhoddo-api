// Where uploaded images live.
//
// With R2 settings (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_BUCKET,
// R2_PUBLIC_URL, R2_PRIVATE_BUCKET) files go to Cloudflare R2. Without them they go to the
// server disk as before, so local development needs no Cloudflare account.
//
// Two kinds of file:
//   public  - event, venue, category and promo images. Anyone can load them.
//             R2: <R2_PUBLIC_BUCKET>/uploads/<name>, served from R2_PUBLIC_URL.
//             Disk: ./uploads/<name>, served by the API at /uploads/<name>.
//   private - images people attach to a registration form (ID cards, photos, certificates).
//             Only the host and admins see them, through links that expire.
//             R2: <R2_PRIVATE_BUCKET>/<key>. Disk: ./private-uploads/<key>, served at /files/private.

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { badRequest } from './errors.js';

const env = (name: string) => process.env[name]?.trim().replace(/^["']|["']$/g, '') || '';

export const LOCAL_UPLOADS_DIR = path.resolve('uploads');
const LOCAL_PRIVATE_DIR = path.resolve('private-uploads');

/** Image types we accept, and the file extension each one is saved with. */
const IMAGE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

export function imageExtension(mimetype: string): string {
  const ext = IMAGE_EXT[mimetype.toLowerCase()];
  if (!ext) throw badRequest('Upload a JPG, PNG, WebP or HEIC image');
  return ext;
}

export const isAllowedImageType = (mimetype: string) => Boolean(IMAGE_EXT[mimetype.toLowerCase()]);

/** Images, or a PDF (terms, consent forms, signed forms). */
export const isAllowedFileType = (mimetype: string) =>
  isAllowedImageType(mimetype) || mimetype.toLowerCase() === 'application/pdf';

/** The extension for an image or PDF. A PDF must really be one (it starts with "%PDF-"). */
export function fileExtension(file: { buffer: Buffer; mimetype: string }): string {
  if (file.mimetype.toLowerCase() === 'application/pdf') {
    if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw badRequest('That file is not a valid PDF');
    return 'pdf';
  }
  const ext = IMAGE_EXT[file.mimetype.toLowerCase()];
  if (!ext) throw badRequest('Upload a JPG, PNG, WebP or HEIC image, or a PDF');
  return ext;
}

function r2Settings() {
  const s = {
    accountId: env('R2_ACCOUNT_ID'),
    accessKeyId: env('R2_ACCESS_KEY_ID'),
    secretAccessKey: env('R2_SECRET_ACCESS_KEY'),
    publicBucket: env('R2_PUBLIC_BUCKET'),
    publicUrl: env('R2_PUBLIC_URL').replace(/\/+$/, ''),
    privateBucket: env('R2_PRIVATE_BUCKET'),
  };
  return s.accountId && s.accessKeyId && s.secretAccessKey ? s : null;
}

/** True when public images go to R2. */
export function r2PublicConfigured(): boolean {
  const s = r2Settings();
  return Boolean(s?.publicBucket && s.publicUrl);
}

function r2PrivateConfigured(): boolean {
  return Boolean(r2Settings()?.privateBucket);
}

/** Where public R2 images are served from, e.g. https://images.rhoddo.com. Null when not on R2. */
export function r2PublicBaseUrl(): string | null {
  return r2PublicConfigured() ? r2Settings()!.publicUrl : null;
}

let client: S3Client | null = null;
export function r2Client(): S3Client {
  const s = r2Settings();
  if (!s) throw new Error('R2 is not configured');
  client ??= new S3Client({
    region: 'auto',
    endpoint: `https://${s.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey },
  });
  return client;
}

const newName = (ext: string) => `${Date.now()}-${randomBytes(6).toString('hex')}.${ext}`;

/**
 * Saves a public image and returns its link. `apiBase` is the API's own address,
 * used for disk storage (e.g. http://localhost:4000).
 */
export async function savePublicImage(
  file: { buffer: Buffer; mimetype: string },
  apiBase: string,
  /** Also accept a PDF (event terms, consent forms). */
  allowPdf = false,
) {
  const ext = allowPdf ? fileExtension(file) : imageExtension(file.mimetype);
  const name = newName(ext);
  if (r2PublicConfigured()) {
    const s = r2Settings()!;
    await r2Client().send(
      new PutObjectCommand({
        Bucket: s.publicBucket,
        Key: `uploads/${name}`,
        Body: file.buffer,
        ContentType: ext === 'pdf' ? 'application/pdf' : file.mimetype,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
    return { url: `${s.publicUrl}/uploads/${name}`, filename: name };
  }
  fs.mkdirSync(LOCAL_UPLOADS_DIR, { recursive: true });
  await fs.promises.writeFile(path.join(LOCAL_UPLOADS_DIR, name), file.buffer);
  return { url: `${apiBase.replace(/\/$/, '')}/uploads/${name}`, filename: name };
}

// ---------- Private form images ----------

/** Keys look like form/<userId>/<32 hex>.<ext>. Anything else is rejected. */
export const FORM_FILE_KEY_RE = /^form\/[A-Za-z0-9_-]{1,40}\/[a-f0-9]{32}\.(jpg|png|webp|gif|heic|heif|pdf)$/;

/** Saves a photo, or a PDF when `allowPdf` (e.g. a signed consent form). */
export async function savePrivateFormImage(userId: string, file: { buffer: Buffer; mimetype: string }, allowPdf = false) {
  const ext = allowPdf ? fileExtension(file) : imageExtension(file.mimetype);
  const key = `form/${userId}/${randomBytes(16).toString('hex')}.${ext}`;
  if (r2PrivateConfigured()) {
    await r2Client().send(
      new PutObjectCommand({
        Bucket: r2Settings()!.privateBucket,
        Key: key,
        Body: file.buffer,
        ContentType: ext === 'pdf' ? 'application/pdf' : file.mimetype,
      }),
    );
  } else {
    const target = path.join(LOCAL_PRIVATE_DIR, key);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, file.buffer);
  }
  return key;
}

/** True if the file was really uploaded (so a form can't point at something missing). */
export async function privateFormImageExists(key: string): Promise<boolean> {
  if (!FORM_FILE_KEY_RE.test(key)) return false;
  if (r2PrivateConfigured()) {
    try {
      await r2Client().send(new HeadObjectCommand({ Bucket: r2Settings()!.privateBucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }
  return fs.existsSync(path.join(LOCAL_PRIVATE_DIR, key));
}

const signingSecret = () => process.env.JWT_SECRET || 'dev-secret';
const sign = (key: string, exp: number) =>
  createHmac('sha256', signingSecret()).update(`private-file:${key}:${exp}`).digest('hex');

/**
 * A link to a private form image that stops working after `seconds` (R2 allows at most 7 days).
 * `apiBase` is used for disk storage, where the API serves the file itself.
 */
export async function privateFormImageUrl(key: string, apiBase: string, seconds = 60 * 60): Promise<string | null> {
  if (!FORM_FILE_KEY_RE.test(key)) return null;
  const ttl = Math.min(seconds, 7 * 24 * 60 * 60);
  if (r2PrivateConfigured()) {
    return getSignedUrl(r2Client(), new GetObjectCommand({ Bucket: r2Settings()!.privateBucket, Key: key }), {
      expiresIn: ttl,
    });
  }
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const q = new URLSearchParams({ key, exp: String(exp), sig: sign(key, exp) });
  return `${apiBase.replace(/\/$/, '')}/files/private?${q}`;
}

/** For the disk fallback: the file path behind a signed link, or null if the link is bad or expired. */
export function localPrivateFileFor(query: { key?: unknown; exp?: unknown; sig?: unknown }): string | null {
  const { key, exp, sig } = query;
  if (typeof key !== 'string' || typeof exp !== 'string' || typeof sig !== 'string') return null;
  if (!FORM_FILE_KEY_RE.test(key) || !/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return null;
  const expected = Buffer.from(sign(key, Number(exp)));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const file = path.join(LOCAL_PRIVATE_DIR, key);
  return fs.existsSync(file) ? file : null;
}

// ---------- Deleting private form images (privacy retention) ----------

/** Every private form image under a prefix (e.g. "form/" or "form/<userId>/"), with when it was saved. */
export async function listPrivateFormImages(prefix = 'form/'): Promise<Array<{ key: string; savedAt: Date }>> {
  if (r2PrivateConfigured()) {
    const out: Array<{ key: string; savedAt: Date }> = [];
    let token: string | undefined;
    do {
      const page = await r2Client().send(
        new ListObjectsV2Command({ Bucket: r2Settings()!.privateBucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const o of page.Contents ?? []) if (o.Key) out.push({ key: o.Key, savedAt: o.LastModified ?? new Date() });
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  }
  const base = path.join(LOCAL_PRIVATE_DIR, prefix);
  if (!fs.existsSync(base)) return [];
  const out: Array<{ key: string; savedAt: Date }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push({ key: path.relative(LOCAL_PRIVATE_DIR, full).split(path.sep).join('/'), savedAt: fs.statSync(full).mtime });
    }
  };
  walk(base);
  return out;
}

/** Permanently deletes private form images. Returns how many were deleted. */
export async function deletePrivateFormImages(keys: string[]): Promise<number> {
  const valid = [...new Set(keys)].filter((k) => FORM_FILE_KEY_RE.test(k));
  if (!valid.length) return 0;
  if (r2PrivateConfigured()) {
    for (let i = 0; i < valid.length; i += 1000) {
      await r2Client().send(
        new DeleteObjectsCommand({
          Bucket: r2Settings()!.privateBucket,
          Delete: { Objects: valid.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
    return valid.length;
  }
  for (const k of valid) fs.rmSync(path.join(LOCAL_PRIVATE_DIR, k), { force: true });
  return valid.length;
}
