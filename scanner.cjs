#!/usr/bin/env node

/**
 * TK Archive Local Scanner
 * Scans local filesystem and populates Firestore with file metadata
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { extractAutoTags } = require('./lib/autoTags.cjs');
const { isVideoFile, extractVideoFrames } = require('./lib/videoFrames.cjs');
const { generateSearchTokens, aiSearchText } = require('./lib/searchTokens.cjs');
const { uploadThumbnail, uploadFrames, uploadImagePreviewWebp } = require('./lib/mediaStorage.cjs');

const execFilePromise = promisify(execFile);

console.log('📦 Loading firebase-admin...');
let admin;
try {
  admin = require('firebase-admin');
  console.log('✅ firebase-admin loaded');
} catch (err) {
  console.error('❌ Failed to load firebase-admin:', err.message);
  process.exit(1);
}

// Initialize Firebase Admin
const keyPath = path.join(__dirname, 'functions/config/serviceAccountKey.json');

if (!fs.existsSync(keyPath)) {
  console.error('❌ Firebase service account key not found!');
  console.error(`\nExpected: ${keyPath}`);
  process.exit(1);
}

const serviceAccount = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  projectId: 'tk-archive-cd9d0'
});

const db = admin.firestore();

// Videos are uploaded here under a deterministic `{fileId}.{ext}` key so the
// frontend can compute the playback URL without any Firestore field for it
// (see src/services/streamingService.ts) — same bucket/convention used by
// scannerDrive.cjs, so local and Drive videos are indistinguishable to the
// player once uploaded.
const VIDEO_BUCKET = 'tk-archive-cd9d0-videos';

// Thumbnails (thumbs/) and video preview frames (frames/) go to the same
// bucket instead of being inlined as base64 in the Firestore document — see
// lib/mediaStorage.cjs.
const mediaBucket = admin.storage().bucket(VIDEO_BUCKET);

// The player no longer streams original files (1-2 GB per view of bucket
// egress); it plays the 720p proxy that enrich.cjs makes. Uploading the
// original is therefore off unless UPLOAD_ORIGINALS=1 is set explicitly.
const UPLOAD_ORIGINALS = process.env.UPLOAD_ORIGINALS === '1';

async function uploadVideoIfNeeded(fullPath, fileId, ext) {
  if (!UPLOAD_ORIGINALS) return;
  const objectName = `${fileId}.${ext.toLowerCase()}`;
  const bucket = admin.storage().bucket(VIDEO_BUCKET);
  const object = bucket.file(objectName);
  const [exists] = await object.exists();
  if (exists) return;
  await bucket.upload(fullPath, { destination: objectName });
}

// The grid/detail-panel thumbnail (generateThumbnail below) is 240px —
// fine for a small tile, but stretched into the full-screen lightbox it
// came out blurry and (before the lightbox sizing fix) cropped. Rather
// than bump every thumbnail to a size too big to keep inlining as base64
// in the Firestore doc (1MB document limit), images get the same
// two-tier treatment video already has: small inline thumbnail for fast
// grid loading, real pixels fetched from Storage on demand for the big
// view. Reuses VIDEO_BUCKET under a previews/ prefix rather than standing
// up a second bucket — same public-read access already configured there,
// same deterministic-filename convention so the frontend computes the
// URL (getImagePreviewUrl in streamingService.ts) without a new Firestore
// field, with graceful fallback to the small thumbnail via onError for
// any file this hasn't been generated for yet.
async function uploadImagePreviewIfNeeded(fullPath, fileId) {
  const objectName = `previews/${fileId}.webp`;
  const bucket = admin.storage().bucket(VIDEO_BUCKET);
  const object = bucket.file(objectName);
  const [exists] = await object.exists();
  if (exists) return;

  const tmpDir = path.join(os.tmpdir(), `preview-${fileId}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    await execFilePromise('qlmanage', ['-t', '-s', '1600', '-o', tmpDir, fullPath], { timeout: 20000 });
    const outputFiles = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.png'));
    if (outputFiles.length === 0) return;
    // qlmanage writes PNG; stored as WebP (see lib/mediaStorage.cjs).
    await uploadImagePreviewWebp(bucket, fileId, path.join(tmpDir, outputFiles[0]));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Configuration
const ARCHIVE_ROOT = process.argv[2] || '/Users/okilavuz/Desktop/Omer/TK-2026';
const FORCE_SCAN = process.argv[3] === '--force';
// Every file's auto-tags are derived from its path RELATIVE TO ARCHIVE_ROOT
// (see extractAutoTags below), so a newly-added subfolder needs to be
// walked with ARCHIVE_ROOT still pointing at the real archive root — not
// scanned as its own root — or it loses the "thy"/"account"/"2026" tags
// every other file gets. But re-walking the whole archive to pick up one
// new subfolder is prohibitively expensive (this scanner has no
// incremental skip — every file gets re-hashed, every video re-extracted,
// regardless of whether it's already indexed). SCAN_START_DIR lets a
// narrower subtree be walked while ARCHIVE_ROOT (passed as argv[2], e.g.
// /Volumes/TRIBAL) still anchors the tag-relative path — added 2026-09-24
// for onboarding a new SKYTRAX2026 folder without re-touching the archive.
const SCAN_START = process.env.SCAN_START_DIR || ARCHIVE_ROOT;

console.log(`📂 Scanning: ${SCAN_START} (etiket kökü: ${ARCHIVE_ROOT})`);
console.log(`🔄 Force: ${FORCE_SCAN}\n`);

// Incremental scan state. `existingLocal` maps fileId -> { size, modifiedAt }
// of every local file already in Firestore (loaded once in run(), without the
// heavy thumbnail/frame fields). A file whose size and mtime still match is
// skipped entirely: no hashing, no frame/thumbnail extraction, no Firestore
// read or write, no storage `exists()` call. `--force` bypasses this.
const existingLocal = new Map();
const scanStats = { unchanged: 0, unchangedBytes: 0 };

async function calculateHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', data => hash.update(data));
    stream.on('end', () => resolve(`sha256:${hash.digest('hex')}`));
    stream.on('error', reject);
  });
}

async function scanDirectory(dirPath, scanId) {
  const files = [];

  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);

      // Skip hidden files and system files
      if (entry.name.startsWith('.')) continue;

      try {
        if (entry.isFile()) {
          const stat = fs.statSync(fullPath);
          const ext = path.extname(entry.name).toLowerCase().slice(1);

          // Deterministic fileId based on file path — same file always
          // gets the same ID, so re-scans update the existing document
          // instead of creating duplicates.
          const fileId = crypto.createHash('sha256').update(`local:${fullPath}`).digest('hex').slice(0, 32);

          // Unchanged since the last scan (same size + mtime): skip it.
          const known = existingLocal.get(fileId);
          if (known && known.size === stat.size && known.modifiedAt === stat.mtime.getTime()) {
            scanStats.unchanged++;
            scanStats.unchangedBytes += stat.size;
            continue;
          }

          // Get MIME type (basic)
          const mimeType = getMimeType(ext);

          // Calculate hash
          const hash = await calculateHash(fullPath);

          // Extract video frames if video file
          let videoPreviewFrames = null;
          if (isVideoFile(fullPath)) {
            videoPreviewFrames = await extractVideoFrames(fullPath, fileId);
            if (videoPreviewFrames) {
              videoPreviewFrames = await uploadFrames(mediaBucket, fileId, videoPreviewFrames);
              console.log(`\n✅ Extracted ${videoPreviewFrames.length} frames from ${entry.name}`);
            }
            try {
              await uploadVideoIfNeeded(fullPath, fileId, ext);
            } catch (uploadErr) {
              console.error(`\n⚠️  Video upload failed for ${entry.name}:`, uploadErr.message);
            }
          }

          // Generate a Quick Look thumbnail for images/documents/PDFs
          let thumbnail = null;
          if (!isVideoFile(fullPath) && canGenerateThumbnail(fullPath)) {
            const thumbData = await generateThumbnail(fullPath, fileId);
            if (thumbData) {
              thumbnail = {
                url: await uploadThumbnail(mediaBucket, fileId, thumbData),
                generated: true,
                generatedAt: Date.now()
              };
            }

            // Only actual raster images get the big lightbox view (PDFs
            // render via their own iframe there, PSD/AI get no preview at
            // all — see FilePreview in DAMDashboard.jsx), so only those
            // need the high-res upload.
            if (mimeType.startsWith('image/')) {
              try {
                await uploadImagePreviewIfNeeded(fullPath, fileId);
              } catch (uploadErr) {
                console.error(`\n⚠️  Image preview upload failed for ${entry.name}:`, uploadErr.message);
              }
            }
          }

          const autoTags = extractAutoTags(path.relative(ARCHIVE_ROOT, fullPath).split(path.sep));

          const fileDoc = {
            fileId,
            name: entry.name,
            path: fullPath,
            source: 'local',
            extension: ext,
            mimeType,
            type: mimeType,
            size: stat.size,
            hash,
            tags: autoTags,
            // Precomputed prefixes of every word in the name/tags, so the
            // free-text search box can use a fast array-contains query
            // instead of scanning every raw document — see lib/searchTokens.cjs.
            searchTokens: generateSearchTokens(entry.name, autoTags),
            videoPreviewFrames: videoPreviewFrames || null,
            thumbnail: thumbnail || null,
            // Flag for the server-side Claude Vision tagging function
            // (functions/tagNewFiles.js) — anything with a visual preview
            // (frames or thumbnail) is eligible, not just video.
            needs_tagging: !!(videoPreviewFrames || thumbnail),
            createdAt: stat.birthtime.getTime(),
            modifiedAt: stat.mtime.getTime(),
            uploadedAt: Date.now(),
            scanId,
            lastScanAt: Date.now(),
            copyright: {
              owner: 'TK',
              year: new Date().getFullYear()
            },
            license: {
              type: 'commercial',
              name: 'Commercial Use'
            },
            status: 'active',
            isDeleted: false
          };

          files.push(fileDoc);
          process.stdout.write('.');
        } else if (entry.isDirectory()) {
          // Recursively scan subdirectories
          const subDirFiles = await scanDirectory(fullPath, scanId);
          files.push(...subDirFiles);
        }
      } catch (err) {
        console.error(`\n⚠️  Error processing ${fullPath}:`, err.message);
      }
    }
  } catch (err) {
    console.error(`\n❌ Error reading directory ${dirPath}:`, err.message);
  }

  return files;
}

function getMimeType(ext) {
  const mimeTypes = {
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    avi: 'video/x-msvideo',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    flv: 'video/x-flv',
    wmv: 'video/x-ms-wmv',
    mts: 'video/mp2t',
    m2ts: 'video/mp2t',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    psd: 'image/vnd.adobe.photoshop',
    ai: 'application/postscript',
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    zip: 'application/zip',
    rar: 'application/x-rar-compressed'
  };
  return mimeTypes[ext.toLowerCase()] || 'application/octet-stream';
}

// isVideoFile/getVideoDuration/extractVideoFrames now live in
// lib/videoFrames.cjs; slugify/extractAutoTags in lib/autoTags.cjs — both
// shared with scannerDrive.cjs.

// File types macOS Quick Look can render a preview for. Covers images,
// documents, PDFs, and Office files without needing per-format libraries.
const THUMBNAIL_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'tiff', 'tif', 'bmp', 'heic',
  'pdf', 'psd', 'ai', 'eps',
  'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'ppt', 'pptx', 'key', 'numbers',
]);

function canGenerateThumbnail(filePath) {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  return THUMBNAIL_EXTENSIONS.has(ext);
}

async function generateThumbnail(filePath, fileId) {
  const tmpDir = path.join(os.tmpdir(), `thumb-${fileId}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    await execFilePromise('qlmanage', ['-t', '-s', '240', '-o', tmpDir, filePath], { timeout: 15000 });

    const outputFiles = fs.readdirSync(tmpDir).filter(f => f.endsWith('.png'));
    if (outputFiles.length === 0) return null;

    const thumbData = fs.readFileSync(path.join(tmpDir, outputFiles[0])).toString('base64');
    return thumbData;
  } catch (err) {
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}


async function run() {
  const startTime = Date.now();

  try {
    // Create scan document
    const scanRef = db.collection('scans').doc();
    const scanId = scanRef.id;

    await scanRef.set({
      scanId,
      source: 'local',
      archivePath: ARCHIVE_ROOT,
      status: 'running',
      startedAt: admin.firestore.Timestamp.now(),
      userId: 'scanner-cli',
      triggerType: 'manual',
      errors: []
    });

    console.log(`\n✅ Created scan: ${scanId}\n`);

    // Load what is already in Firestore for local files — only size and
    // modifiedAt, so the multi-KB thumbnail/frame fields are not downloaded.
    if (!FORCE_SCAN) {
      console.log(`🔎 Loading known local files (size + modifiedAt only)...`);
      const known = db.collection('files').where('source', '==', 'local').select('size', 'modifiedAt');
      for await (const doc of known.stream()) {
        const d = doc.data();
        existingLocal.set(doc.id, { size: d.size, modifiedAt: d.modifiedAt });
      }
      console.log(`  ${existingLocal.size} files already known\n`);
    }

    // Scan directory (unchanged files are skipped inside scanDirectory)
    console.log(`🔍 Scanning directory...`);
    const files = await scanDirectory(SCAN_START, scanId);
    console.log(`\n📁 ${files.length} new/changed, ${scanStats.unchanged} unchanged (skipped)\n`);

    // Preserve curation from previous scans — tags (manual and Claude
    // Vision), copyright/rights edits. Each write below is a full
    // fileRef.set(file), so without this a re-scan would silently wipe out
    // that work AND re-flag needs_tagging on every file, re-billing the
    // Claude Vision pass for the whole archive every time someone re-scans.
    // Only fields that reflect the file's actual on-disk state (size, hash,
    // thumbnail, scan bookkeeping) are meant to refresh.
    console.log(`🔎 Checking for existing curation to preserve...`);
    const PRESERVE_FIELDS = [
      'tags', 'needs_tagging', 'tagSource', 'taggedAt', 'ai',
      'description', 'descriptionSource', 'copyright', 'license', 'usage',
    ];
    const existingByFileId = new Map();
    const CHUNK_SIZE = 300;
    for (let i = 0; i < files.length; i += CHUNK_SIZE) {
      const chunk = files.slice(i, i + CHUNK_SIZE);
      const refs = chunk.map((f) => db.collection('files').doc(f.fileId));
      const snaps = await db.getAll(...refs);
      for (const snap of snaps) {
        if (snap.exists) existingByFileId.set(snap.id, snap.data());
      }
    }
    for (const file of files) {
      const existing = existingByFileId.get(file.fileId);
      if (!existing) continue;
      for (const field of PRESERVE_FIELDS) {
        if (existing[field] !== undefined) file[field] = existing[field];
      }
      // Preserving may have swapped in curated tags (manually added after
      // the auto-tag pass) — recompute searchTokens from whichever tags
      // actually ended up on the file, not the pre-preserve auto tags.
      file.searchTokens = generateSearchTokens(file.name, file.tags, aiSearchText(file.ai));
    }
    console.log(`  Preserved curation on ${existingByFileId.size} already-scanned files\n`);

    // Write files to Firestore (direct writes with detailed logging)
    if (files.length > 0) {
      console.log(`💾 Writing to Firestore...`);
      let totalWritten = 0;
      let failedCount = 0;
      const videoWrites = [];

      for (let idx = 0; idx < files.length; idx++) {
        const file = files[idx];
        try {
          const fileRef = db.collection('files').doc(file.fileId);

          if (file.videoPreviewFrames) {
            const docSizeKB = (JSON.stringify(file).length / 1024).toFixed(2);
            console.log(`  📝 [${idx+1}/${files.length}] ${file.name.substring(0,40)}: ${docSizeKB} KB, ${file.videoPreviewFrames.length} frames`);
            videoWrites.push({ fileId: file.fileId, name: file.name });
          }

          await fileRef.set(file);
          totalWritten++;
        } catch (writeErr) {
          console.error(`  ❌ [${idx+1}] Failed to write ${file.name}:`, writeErr.code, writeErr.message);
          failedCount++;
        }
      }

      const filesWithFrames = files.filter(f => f.videoPreviewFrames).length;
      console.log(`✅ Wrote ${totalWritten} files to Firestore${failedCount > 0 ? ` (${failedCount} failed)` : ''}`);
      console.log(`📸 Files with videoPreviewFrames: ${filesWithFrames}`);

      // TEST: Verify one video file was written
      if (filesWithFrames > 0) {
        console.log(`\n📋 Verifying write...`);
        const videoFile = files.find(f => f.videoPreviewFrames);
        const verifyRef = await db.collection('files').doc(videoFile.fileId).get();
        if (verifyRef.exists) {
          const data = verifyRef.data();
          console.log(`  ✅ Found ${data.name}`);
          console.log(`     Has videoPreviewFrames: ${!!data.videoPreviewFrames}`);
        } else {
          console.log(`  ❌ Document not found!`);
        }
      }
      console.log('');
    }

    // Update scan with results
    const duration = Date.now() - startTime;
    const totalSizeBytes = files.reduce((sum, f) => sum + f.size, 0) + scanStats.unchangedBytes;
    const totalFiles = files.length + scanStats.unchanged;
    const newFiles = files.filter((f) => !existingLocal.has(f.fileId)).length;

    await scanRef.update({
      status: 'completed',
      completedAt: admin.firestore.Timestamp.now(),
      duration,
      results: {
        totalFiles,
        totalSizeBytes,
        totalSizeGB: Math.round(totalSizeBytes / 1024 / 1024 / 1024 * 100) / 100,
        newFiles,
        deletedFiles: 0,
        modifiedFiles: files.length - newFiles,
        unchangedFiles: scanStats.unchanged,
        fileTypes: {}
      }
    });

    console.log(`✨ Scan completed!`);
    console.log(`⏱️  Duration: ${Math.round(duration / 1000)}s`);
    console.log(`📊 Total files: ${totalFiles} (${newFiles} new, ${files.length - newFiles} modified, ${scanStats.unchanged} unchanged)`);
    console.log(`💾 Total size: ${Math.round(totalSizeBytes / 1024 / 1024 / 1024 * 100) / 100} GB\n`);

    process.exit(0);
  } catch (error) {
    console.error(`\n❌ Scan failed:`, error.message);
    console.error(error);
    process.exit(1);
  }
}

run();
