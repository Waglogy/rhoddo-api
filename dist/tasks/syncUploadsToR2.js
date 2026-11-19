// Copies every image in ./uploads (the server disk) to the public R2 bucket, under the same
// name, so older image links keep working once images are served from R2.
// Safe to run again: files already in R2 are skipped. Nothing is deleted from the disk.
// Run with: node dist/tasks/syncUploadsToR2.js  (the deploy runs it before starting the API)
import fs from 'fs';
import path from 'path';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { LOCAL_UPLOADS_DIR, r2Client, r2PublicConfigured } from '../lib/storage.js';
const CONTENT_TYPES = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
};
async function main() {
    if (!r2PublicConfigured()) {
        console.log('[sync-uploads] R2 is not configured, nothing to copy.');
        return;
    }
    const bucket = process.env.R2_PUBLIC_BUCKET.trim().replace(/^["']|["']$/g, '');
    const files = fs.existsSync(LOCAL_UPLOADS_DIR)
        ? fs.readdirSync(LOCAL_UPLOADS_DIR).filter((f) => !f.startsWith('.') && fs.statSync(path.join(LOCAL_UPLOADS_DIR, f)).isFile())
        : [];
    let copied = 0;
    let skipped = 0;
    for (const name of files) {
        const key = `uploads/${name}`;
        try {
            await r2Client().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
            skipped++;
            continue;
        }
        catch {
            // Not in R2 yet.
        }
        const type = CONTENT_TYPES[path.extname(name).toLowerCase()];
        await r2Client().send(new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: fs.readFileSync(path.join(LOCAL_UPLOADS_DIR, name)),
            // Unknown types are sent as downloads, never shown as web pages.
            ContentType: type ?? 'application/octet-stream',
            ...(type ? {} : { ContentDisposition: 'attachment' }),
            CacheControl: 'public, max-age=31536000, immutable',
        }));
        copied++;
    }
    console.log(`[sync-uploads] ${files.length} files: ${copied} copied to R2, ${skipped} already there.`);
}
main().catch((err) => {
    console.error('[sync-uploads] failed:', err instanceof Error ? err.message : err);
    process.exit(1);
});
