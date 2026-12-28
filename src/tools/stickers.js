import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import webp from 'node-webpmux';
import { createLogger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);
const log = createLogger('stickers');

export const DEFAULT_MOODS = [
  'blase',
  'indifferente',
  'irritee',
  'fatiguee',
  'flemmarde',
  'reflexive',
  'contente',
  'surprise',
];

export const DEFAULT_STICKER_PACK = 'Anby Lycoris • C-2';
export const DEFAULT_STICKER_AUTHOR = 'Anby Lycoris • C-2';

const MOOD_ALIASES = new Map([
  ['blasee', 'blase'],
  ['blasée', 'blase'],
  ['blasé', 'blase'],
  ['indifférente', 'indifferente'],
  ['irritée', 'irritee'],
  ['angry', 'irritee'],
  ['mad', 'irritee'],
  ['fatiguée', 'fatiguee'],
  ['tired', 'fatiguee'],
  ['sleepy', 'fatiguee'],
  ['lazy', 'flemmarde'],
  ['réfléchie', 'reflexive'],
  ['thinking', 'reflexive'],
  ['happy', 'contente'],
  ['laugh', 'contente'],
  ['ok', 'contente'],
  ['surprised', 'surprise'],
  ['shock', 'surprise'],
  ['default', 'blase'],
]);

export function normalizeMood(mood) {
  const raw = String(mood || 'blase').trim().toLowerCase();
  return MOOD_ALIASES.get(raw) || raw.replace(/[^a-z0-9_-]/g, '') || 'blase';
}

/**
 * Construit un bloc EXIF WhatsApp valide avec la description « Anby Lycoris • C-2 ».
 */
export function buildStickerExif(packName = DEFAULT_STICKER_PACK, authorName = DEFAULT_STICKER_AUTHOR) {
  const json = {
    'sticker-pack-id': `anby-lycoris-${crypto.randomBytes(6).toString('hex')}`,
    'sticker-pack-name': packName || DEFAULT_STICKER_PACK,
    'sticker-pack-publisher': authorName || DEFAULT_STICKER_AUTHOR,
    emojis: ['⚡', '🍔'],
  };
  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf-8');
  const exif = Buffer.concat([exifAttr, jsonBuf]);
  exif.writeUIntLE(jsonBuf.length, 14, 4);
  return exif;
}

/**
 * Vérifie si un Buffer WebP contient déjà la description attendue dans son chunk EXIF.
 */
function hasExpectedExif(exifBuf, packName) {
  if (!exifBuf || exifBuf.length === 0) return false;
  try {
    return exifBuf.toString('utf8').includes(packName || DEFAULT_STICKER_PACK);
  } catch {
    return false;
  }
}

/**
 * Injecte en pur JS (node-webpmux, zéro dépendance native Termux) la description EXIF WhatsApp.
 * Si le sticker a déjà la bonne description ou si WebP est atypique, retourne le buffer intact sans planter.
 */
export async function attachStickerExif(
  webpBuffer,
  packName = DEFAULT_STICKER_PACK,
  authorName = DEFAULT_STICKER_AUTHOR
) {
  try {
    const img = new webp.Image();
    await img.load(webpBuffer);
    if (hasExpectedExif(img.exif, packName)) {
      return webpBuffer;
    }
    img.exif = buildStickerExif(packName, authorName);
    return await img.save(null);
  } catch (err) {
    log.warn(`Injection EXIF ignorée (fallback brut Termux): ${err.message}`);
    return webpBuffer;
  }
}

/**
 * Convertit une image, un GIF ou une courte vidéo en sticker WhatsApp 512x512 WebP.
 * Utilise ffmpeg si disponible, avec fallback cwebp sur Termux pour les images statiques.
 */
export async function mediaToSticker(
  inputBuffer,
  {
    isAnimated = false,
    inputExt = isAnimated ? 'mp4' : 'png',
    packName = DEFAULT_STICKER_PACK,
    authorName = DEFAULT_STICKER_AUTHOR,
    tmpDir = './data/tmp',
    cropSquare = false,
  } = {}
) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const id = crypto.randomBytes(6).toString('hex');
  const inputPath = path.join(tmpDir, `in_${id}.${inputExt}`);
  const outputPath = path.join(tmpDir, `out_${id}.webp`);

  fs.writeFileSync(inputPath, inputBuffer);

  const scaleFilter = cropSquare
    ? 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512'
    : 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';

  const args = isAnimated
    ? [
        '-y',
        '-i', inputPath,
        '-t', '7',
        '-vf', `${scaleFilter},fps=12`,
        '-vcodec', 'libwebp',
        '-lossless', '0',
        '-qscale', '55',
        '-loop', '0',
        '-preset', 'default',
        '-an',
        '-vsync', '0',
        outputPath,
      ]
    : [
        '-y',
        '-i', inputPath,
        '-vf', scaleFilter,
        '-vcodec', 'libwebp',
        '-lossless', '0',
        '-qscale', '78',
        '-preset', 'default',
        outputPath,
      ];

  try {
    try {
      await execFileAsync('ffmpeg', args, { timeout: 30_000 });
    } catch (ffmpegErr) {
      if (!isAnimated && ffmpegErr?.code === 'ENOENT') {
        // Fallback Termux si ffmpeg absent mais cwebp installé
        await execFileAsync('cwebp', ['-q', '78', '-resize', '512', '0', inputPath, '-o', outputPath], {
          timeout: 30_000,
        });
      } else {
        throw ffmpegErr;
      }
    }
    const rawWebp = fs.readFileSync(outputPath);
    return await attachStickerExif(rawWebp, packName, authorName);
  } finally {
    for (const f of [inputPath, outputPath]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // nettoyage best-effort
      }
    }
  }
}

/**
 * Gestionnaire de la bibliothèque locale de stickers d'Anby.
 * Aucun appel ffmpeg n'est requis pour l'envoi des .webp existants : lecture disque + EXIF pur JS.
 */
export class StickerLibrary {
  constructor({
    stickersDir,
    memory,
    packName = DEFAULT_STICKER_PACK,
    authorName = DEFAULT_STICKER_AUTHOR,
    tmpDir = './data/tmp',
  }) {
    this.stickersDir = stickersDir;
    this.memory = memory;
    this.packName = packName || DEFAULT_STICKER_PACK;
    this.authorName = authorName || DEFAULT_STICKER_AUTHOR;
    this.tmpDir = tmpDir;
    this.cache = new Map(); // filePath -> Buffer WebP avec EXIF déjà injecté
    this.initFolders();
    this.syncFromDisk();
  }

  initFolders() {
    for (const mood of DEFAULT_MOODS) {
      fs.mkdirSync(path.join(this.stickersDir, mood), { recursive: true });
    }
  }

  syncFromDisk() {
    if (!fs.existsSync(this.stickersDir)) return;
    const entries = fs.readdirSync(this.stickersDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const mood = normalizeMood(entry.name);
      const moodDir = path.join(this.stickersDir, entry.name);
      const files = fs.readdirSync(moodDir);
      for (const file of files) {
        if (file.toLowerCase().endsWith('.webp')) {
          this.memory.registerSticker({
            mood,
            filePath: path.join(moodDir, file),
            addedBy: 'disk',
          });
        }
      }
    }
  }

  getAvailableMoods() {
    return this.memory.getStickerMoodCounts().filter((r) => r.count > 0).map((r) => r.mood);
  }

  getMoodSummary() {
    return this.memory.getStickerMoodCounts();
  }

  async saveSticker(
    buffer,
    { mood = 'blase', isWebp = false, isAnimated = false, inputExt = 'png', addedBy = '' } = {}
  ) {
    const cleanMood = normalizeMood(mood);
    const moodDir = path.join(this.stickersDir, cleanMood);
    fs.mkdirSync(moodDir, { recursive: true });

    const finalWebp = isWebp
      ? await attachStickerExif(buffer, this.packName, this.authorName)
      : await mediaToSticker(buffer, {
          isAnimated,
          inputExt,
          packName: this.packName,
          authorName: this.authorName,
          tmpDir: this.tmpDir,
        });

    const filename = `sticker_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.webp`;
    const filePath = path.join(moodDir, filename);
    fs.writeFileSync(filePath, finalWebp);
    this.cache.set(filePath, finalWebp);
    this.memory.registerSticker({ mood: cleanMood, filePath, addedBy });

    return { mood: cleanMood, filePath, size: finalWebp.length };
  }

  /**
   * Sélectionne un sticker pour une humeur donnée et garantit la description EXIF « Anby Lycoris • C-2 ».
   * Sans dépendance native (fonctionne même sans ffmpeg sur Termux).
   */
  async pickStickerBuffer(mood) {
    const normMood = normalizeMood(mood);
    let rows = this.memory.getStickersByMood(normMood);
    if (rows.length === 0 && normMood !== 'blase') {
      rows = this.memory.getStickersByMood('blase');
    }
    if (rows.length === 0) {
      const available = this.getAvailableMoods();
      if (available.length > 0) {
        rows = this.memory.getStickersByMood(available[0]);
      }
    }

    const valid = rows.filter((r) => {
      if (fs.existsSync(r.file_path)) return true;
      this.memory.removeStickerRecord(r.file_path);
      this.cache.delete(r.file_path);
      return false;
    });
    if (valid.length === 0) return null;

    const pool = valid.slice(0, Math.min(3, valid.length));
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    this.memory.incrementStickerUsage(chosen.id);

    let buf = this.cache.get(chosen.file_path);
    if (!buf) {
      const raw = fs.readFileSync(chosen.file_path);
      buf = await attachStickerExif(raw, this.packName, this.authorName);
      this.cache.set(chosen.file_path, buf);
    }

    return {
      mood: chosen.mood,
      filePath: chosen.file_path,
      buffer: buf,
    };
  }
}
