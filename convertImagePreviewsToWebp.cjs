#!/usr/bin/env node
/**
 * One-off: converts the existing 1600px lightbox previews in the media bucket
 * from PNG (previews/{fileId}.png) to WebP (previews/{fileId}.webp) and gives
 * them a 30-day Cache-Control. New previews are already written as WebP
 * (lib/mediaStorage.cjs); the lightbox tries .webp first, then .png.
 *
 * Read-only unless --apply is given. PNGs are never deleted here: once the
 * WebP copies are checked, removing the PNGs is a separate decision.
 *
 * Usage: node convertImagePreviewsToWebp.cjs [--apply] [--limit N]
 */
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const { MEDIA_BUCKET, uploadImagePreviewWebp } = require('./lib/mediaStorage.cjs');

const key = JSON.parse(fs.readFileSync(path.join(__dirname, 'functions/config/serviceAccountKey.json'), 'utf8'));
admin.initializeApp({ credential: admin.credential.cert(key), projectId: 'tk-archive-cd9d0' });
const bucket = admin.storage().bucket(MEDIA_BUCKET);

const apply = process.argv.includes('--apply');
const limitArg = process.argv.indexOf('--limit');
const limit = limitArg > -1 ? Number(process.argv[limitArg + 1]) : Infinity;

async function run() {
  const [files] = await bucket.getFiles({ prefix: 'previews/' });
  const pngs = files.filter((f) => f.name.endsWith('.png'));
  const existing = new Set(files.filter((f) => f.name.endsWith('.webp')).map((f) => f.name));
  const todo = pngs.filter((f) => !existing.has(f.name.replace(/\.png$/, '.webp'))).slice(0, limit);
  const pngBytes = todo.reduce((n, f) => n + Number(f.metadata.size || 0), 0);
  console.log(`${pngs.length} PNG önizleme, ${todo.length} tanesinin WebP'si yok (${(pngBytes / 1e9).toFixed(2)} GB).`);
  if (!apply) {
    console.log('Deneme modu: hiçbir şey yazılmadı. Dönüştürmek için --apply ekleyin.');
    return;
  }
  let done = 0;
  let webpBytes = 0;
  for (const f of todo) {
    const fileId = path.basename(f.name, '.png');
    const tmp = path.join(require('os').tmpdir(), `${fileId}.png`);
    try {
      await f.download({ destination: tmp });
      const saved = await uploadImagePreviewWebp(bucket, fileId, tmp);
      if (saved) {
        const [meta] = await bucket.file(saved).getMetadata();
        webpBytes += Number(meta.size || 0);
        done++;
      }
    } catch (e) {
      console.error(`✗ ${f.name}: ${e.message}`);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    if (done % 50 === 0) process.stdout.write(`\r${done}/${todo.length}`);
  }
  console.log(`\n${done} WebP yazıldı, toplam ${(webpBytes / 1e9).toFixed(2)} GB.`);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
