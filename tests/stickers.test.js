import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import webp from 'node-webpmux';
import { MemoryStore } from '../src/db/memory.js';
import { ANBY_MOODS } from '../src/persona/anby.js';
import { StickerLibrary, attachStickerExif } from '../src/tools/stickers.js';

test('StickerLibrary charge les 8 humeurs du repo et garantit EXIF « Anby Lycoris • C-2 » sans ffmpeg', async () => {
  const mem = new MemoryStore(':memory:');
  try {
    const lib = new StickerLibrary({
      stickersDir: path.resolve('stickers'),
      memory: mem,
      packName: 'Anby Lycoris • C-2',
      authorName: 'Anby Lycoris • C-2',
    });

    const moods = lib.getAvailableMoods();
    for (const m of ANBY_MOODS) {
      assert.equal(moods.includes(m), true, `Humeur manquante: ${m}`);
    }

    for (const m of ANBY_MOODS) {
      const picked = await lib.pickStickerBuffer(m);
      assert.ok(picked?.buffer instanceof Buffer);
      assert.equal(picked.mood, m);

      const img = new webp.Image();
      await img.load(picked.buffer);
      assert.equal(img.width, 512);
      assert.equal(img.height, 512);
      assert.equal(img.exif?.toString('utf8').includes('Anby Lycoris • C-2'), true);
    }

    // Vérifie le fallback sûr si un buffer invalide est passé sur Termux
    const weird = Buffer.from('not-a-webp');
    const safeOut = await attachStickerExif(weird, 'Anby Lycoris • C-2', 'Anby Lycoris • C-2');
    assert.equal(safeOut.equals(weird), true);
  } finally {
    mem.close();
  }
});
