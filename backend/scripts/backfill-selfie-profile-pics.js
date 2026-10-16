// Backfill users.profile_pic_url from the selfies already sitting in S3.
//
// Until the promotion fix, a temp selfie uploaded to S3 was never copied to a permanent key or
// written to the user, so the admin had no photo to run a face match against. The objects are
// still in the bucket: this script finds, per user without a profile photo, the newest
// users/<mobile>/LIVE_PHOTO/ object, else the newest temp/<mobile>/ object (copied to a permanent
// key), and stores its URL.
//
// Dry run by default (prints counts only). Pass --apply to write. --limit N caps the users touched.
//   node scripts/backfill-selfie-profile-pics.js [--apply] [--limit 50] [--base-url https://app.finncube.com]
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { S3Client, ListObjectsV2Command, CopyObjectCommand } = require('@aws-sdk/client-s3');
const db = require('../db');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const limitIndex = args.indexOf('--limit');
const LIMIT = limitIndex >= 0 ? Number(args[limitIndex + 1]) || 0 : 0;
const baseUrlIndex = args.indexOf('--base-url');
const BASE_URL = String(
  (baseUrlIndex >= 0 && args[baseUrlIndex + 1]) || process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || process.env.BACKEND_BASE_URL || ''
).trim().replace(/\/+$/, '');
const BUCKET = process.env.AWS_S3_BUCKET;

const sanitizeUploadPathSegment = (value, fallback = 'unknown') => {
  const normalized = String(value || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return normalized || fallback;
};

async function listAll(s3, prefix) {
  const objects = [];
  let token;
  do {
    const out = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000 }));
    objects.push(...(out.Contents || []));
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  return objects;
}

const newest = (objects) => objects
  .filter((o) => /\.(png|jpe?g|webp|heic)$/i.test(o.Key))
  .sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified))[0] || null;

async function main() {
  if (!BUCKET) throw new Error('AWS_S3_BUCKET is not set');
  if (!BASE_URL) throw new Error('No public base URL: set PUBLIC_BASE_URL or pass --base-url');
  const s3 = new S3Client({ region: process.env.AWS_REGION || 'ap-south-1' });

  const users = await db.query(
    `SELECT id, mobile_number FROM users
     WHERE COALESCE(profile_pic_url, '') = '' AND COALESCE(mobile_number, '') <> ''
     ORDER BY id ASC${LIMIT > 0 ? ` LIMIT ${LIMIT}` : ''}`
  );
  const summary = { candidates: users.length, fromPermanent: 0, fromTemp: 0, noSelfie: 0, written: 0, failed: 0 };

  for (const user of users) {
    const segment = sanitizeUploadPathSegment(user.mobile_number, '');
    if (!segment) { summary.noSelfie += 1; continue; }
    try {
      let key = newest(await listAll(s3, `users/${segment}/LIVE_PHOTO/`))?.Key || null;
      let source = 'permanent';
      if (!key) {
        const temp = newest(await listAll(s3, `temp/${segment}/`));
        if (!temp) { summary.noSelfie += 1; continue; }
        source = 'temp';
        const extension = path.extname(temp.Key).toLowerCase() || '.png';
        key = path.posix.join('users', segment, 'LIVE_PHOTO', `${Date.now()}-backfilled-selfie${extension}`);
        if (APPLY) {
          await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${temp.Key}`, Key: key }));
        }
      }
      if (source === 'permanent') summary.fromPermanent += 1; else summary.fromTemp += 1;
      if (APPLY) {
        const url = `${BASE_URL}/api/view-image?key=${encodeURIComponent(key)}`;
        await db.execute(`UPDATE users SET profile_pic_url = ? WHERE id = ? AND COALESCE(profile_pic_url, '') = ''`, [url, user.id]);
        summary.written += 1;
      }
    } catch (error) {
      summary.failed += 1;
      console.error(`user ${user.id}: ${error.message}`);
    }
  }
  console.log(`${APPLY ? 'APPLIED' : 'DRY RUN'} ${JSON.stringify(summary)}`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => { console.error(error.message); process.exit(1); });
