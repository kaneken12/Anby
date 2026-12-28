import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BufferJSON, initAuthCreds } from '@whiskeysockets/baileys';

import { MemoryStore } from '../src/db/memory.js';
import {
  computeDeviceHash,
  decodePortableSession,
  deriveShortSessionId,
  encodePortableSession,
  exportSessionFromAuthDir,
  restoreSessionToAuthDir,
  tryAutoRecoverCorruptedAuth,
  useResilientAuthState,
} from '../src/auth/sessionManager.js';
import { handleCommand } from '../src/bot/commands.js';

function makeFakeRegisteredCreds(phone = '237692798136', advSeed = 'secret-device-1') {
  const creds = initAuthCreds();
  creds.registered = true;
  creds.me = { id: `${phone}:12@s.whatsapp.net`, name: 'Anby' };
  creds.advSecretKey = Buffer.from(advSeed).toString('base64');
  return creds;
}

function makeTempDir(prefix = 'anby-sess-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('encodePortableSession et decodePortableSession préservent les clés BufferJSON et nettoient le formatage', () => {
  const creds = makeFakeRegisteredCreds();
  const keys = {
    'app-state-sync-key-AAAA1.json': { keyData: Buffer.from('sync-key-bytes') },
    'pre-key-1.json': { private: Buffer.from('priv'), public: Buffer.from('pub') },
    'session-12345.0.json': { shouldBeExcludedFromPortable: true },
  };

  const token = encodePortableSession({ sessionId: 'anby-test-1', creds, keys });
  assert.ok(token.startsWith('ANBY~'));

  // Simule un copier-coller WhatsApp avec astérisques et retours à la ligne
  const noisy = `*${token.slice(0, 50)}\n${token.slice(50)}*`;
  const decoded = decodePortableSession(noisy);

  assert.equal(decoded.sessionId, 'anby-test-1');
  assert.equal(decoded.phone, '237692798136');
  assert.equal(decoded.creds.registered, true);
  assert.ok(Buffer.isBuffer(decoded.creds.noiseKey.private));
  assert.ok(decoded.keys['app-state-sync-key-AAAA1.json']);
  assert.ok(decoded.keys['pre-key-1.json']);
  assert.equal(decoded.keys['session-12345.0.json'], undefined);

  assert.throws(() => decodePortableSession('INVALID~abc'), /Format SESSION_ID invalide/);
});

test('exportSessionFromAuthDir + restoreSessionToAuthDir restaurent après suppression totale de auth_info', () => {
  const root = makeTempDir();
  const authDir = path.join(root, 'auth_info');
  const freshAuthDir = path.join(root, 'fresh_auth_info');
  const sessionFile = path.join(root, 'data', 'session_id.txt');
  const mem = new MemoryStore(':memory:');

  try {
    fs.mkdirSync(authDir, { recursive: true });
    const creds = makeFakeRegisteredCreds('237692798136', 'adv-device-alpha');
    fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify(creds, BufferJSON.replacer));
    fs.writeFileSync(
      path.join(authDir, 'app-state-sync-key-AAA.json'),
      JSON.stringify({ keyData: Buffer.from('abc') }, BufferJSON.replacer)
    );
    fs.writeFileSync(
      path.join(authDir, 'session-999.0.json'),
      JSON.stringify({ ratchet: 'local-state' }, BufferJSON.replacer)
    );

    const exported = exportSessionFromAuthDir(authDir, {
      memory: mem,
      sessionFilePath: sessionFile,
    });
    assert.ok(exported.sessionId.startsWith('anby-8136-'));
    assert.equal(exported.isNew, true);
    assert.ok(fs.existsSync(sessionFile));
    assert.ok(fs.readFileSync(sessionFile, 'utf8').includes(exported.portableToken));

    // 1. Restauration par ID court depuis SQLite dans un nouveau dossier
    const resShort = restoreSessionToAuthDir(exported.sessionId, freshAuthDir, { memory: mem });
    assert.equal(resShort.restored, true);
    assert.equal(resShort.source, 'sqlite');
    assert.ok(fs.existsSync(path.join(freshAuthDir, 'creds.json')));
    assert.ok(fs.existsSync(path.join(freshAuthDir, 'session-999.0.json')));

    // 2. Appel idempotent : ne doit pas écraser une session identique déjà active si force=false
    const resSame = restoreSessionToAuthDir(exported.portableToken, freshAuthDir, { memory: mem });
    assert.equal(resSame.restored, false);
    assert.equal(resSame.reason, 'already_active');

    // 3. Restauration sur un Termux vierge (sans SQLite) uniquement via ANBY~...
    const wipedAuthDir = path.join(root, 'wiped_termux_auth');
    const resPortable = restoreSessionToAuthDir(exported.portableToken, wipedAuthDir, { memory: null });
    assert.equal(resPortable.restored, true);
    assert.equal(resPortable.source, 'portable');
    const restoredCreds = JSON.parse(
      fs.readFileSync(path.join(wipedAuthDir, 'creds.json'), 'utf8'),
      BufferJSON.reviver
    );
    assert.equal(restoredCreds.registered, true);
    assert.equal(computeDeviceHash(restoredCreds), exported.deviceHash);

    // 4. Changement vers une autre session nettoie les anciennes clés
    const otherCreds = makeFakeRegisteredCreds('237611223344', 'adv-device-beta');
    const otherToken = encodePortableSession({ sessionId: 'anby-beta', creds: otherCreds, keys: {} });
    const switched = restoreSessionToAuthDir(otherToken, freshAuthDir, { memory: mem });
    assert.equal(switched.restored, true);
    assert.equal(switched.reason, 'switched_session');
    assert.equal(fs.existsSync(path.join(freshAuthDir, 'session-999.0.json')), false);
  } finally {
    mem.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('useResilientAuthState et tryAutoRecoverCorruptedAuth protègent contre la corruption Termux', async () => {
  const root = makeTempDir('anby-resilient-');
  const authDir = path.join(root, 'auth_info');
  const mem = new MemoryStore(':memory:');

  try {
    const auth = await useResilientAuthState(authDir);
    const fakeCreds = makeFakeRegisteredCreds('237655443322', 'adv-resilient');
    Object.assign(auth.state.creds, fakeCreds);
    await auth.saveCreds();
    await auth.state.keys.set({ pre: { '1': { pub: Buffer.from('p1') } } });

    assert.ok(fs.existsSync(path.join(authDir, 'creds.json.bak')));

    // Simule un crash Termux qui tronque creds.json
    fs.writeFileSync(path.join(authDir, 'creds.json'), '{"noiseKey":');
    const recBak = tryAutoRecoverCorruptedAuth(authDir, { memory: mem });
    assert.equal(recBak.recovered, true);
    assert.equal(recBak.source, 'creds.json.bak');

    // Simule une perte de creds.json + .bak mais sauvegarde présente dans SQLite
    exportSessionFromAuthDir(authDir, { memory: mem, customSessionId: 'anby-safe' });
    fs.writeFileSync(path.join(authDir, 'creds.json'), 'CORRUPT');
    fs.unlinkSync(path.join(authDir, 'creds.json.bak'));

    const recSql = tryAutoRecoverCorruptedAuth(authDir, { memory: mem });
    assert.equal(recSql.recovered, true);
    assert.equal(recSql.source, 'sqlite:anby-safe');

    const authReloaded = await useResilientAuthState(authDir);
    assert.equal(authReloaded.state.creds.registered, true);
    assert.equal(deriveShortSessionId(authReloaded.state.creds, 'anby-safe'), 'anby-safe');
  } finally {
    mem.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('La commande !session envoie le SESSION_ID en privé sans gras pour owner et refuse les non-owners', async () => {
  const root = makeTempDir('anby-cmd-sess-');
  const authDir = path.join(root, 'auth_info');
  const mem = new MemoryStore(':memory:');

  try {
    fs.mkdirSync(authDir, { recursive: true });
    const creds = makeFakeRegisteredCreds('237692798136', 'adv-cmd-test');
    fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify(creds, BufferJSON.replacer));

    const sent = [];
    const fakeSock = {
      sendMessage: async (jid, payload) => {
        sent.push({ jid, payload });
        return { key: { id: `m-${sent.length}` } };
      },
    };
    const fakeConfig = {
      prefix: '!',
      botName: 'Anby',
      alwaysBold: true,
      autoStickers: false,
      stickerEveryMessage: false,
      authDir,
      sessionName: '',
      sessionFile: path.join(root, 'session_id.txt'),
      timezone: 'Africa/Douala',
    };

    // Non-owner refusé
    await handleCommand({
      sock: fakeSock,
      baileysMsg: { key: { remoteJid: 'g1@g.us', id: 'in-1' } },
      chatId: 'g1@g.us',
      senderId: '237600000001@s.whatsapp.net',
      senderPhone: '237600000001',
      senderName: 'Random',
      parsed: { text: '!session', media: {} },
      perms: { isOwner: false, isMother: false },
      isGroup: true,
      config: fakeConfig,
      memory: mem,
    });
    assert.equal(sent.length, 1);
    assert.ok(sent[0].payload.text.includes('mana'));

    // Owner en groupe -> envoie en DM + token brut sans astérisques
    sent.length = 0;
    await handleCommand({
      sock: fakeSock,
      baileysMsg: { key: { remoteJid: 'g1@g.us', id: 'in-2' } },
      chatId: 'g1@g.us',
      senderId: '237692798136@s.whatsapp.net',
      senderPhone: '237692798136',
      senderName: 'Boss',
      parsed: { text: '!session', media: {} },
      perms: { isOwner: true, isMother: true },
      isGroup: true,
      config: fakeConfig,
      memory: mem,
    });

    assert.equal(sent.length, 3);
    assert.equal(sent[0].jid, '237692798136@s.whatsapp.net');
    assert.equal(sent[1].jid, '237692798136@s.whatsapp.net');
    assert.ok(sent[1].payload.text.startsWith('ANBY~'));
    assert.equal(sent[1].payload.text.includes('*'), false);
    assert.equal(sent[2].jid, 'g1@g.us');
  } finally {
    mem.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
