import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

export const SESSION_TOKEN_PREFIX = 'ANBY~';
const AUTH_FILE_PREFIXES = ['pre-key-', 'session-', 'sender-key-', 'app-state-sync-'];
const PORTABLE_KEY_PREFIXES = ['app-state-sync-key-', 'pre-key-'];

const fileQueues = new Map();

function withFileLock(filePath, fn) {
  const prev = fileQueues.get(filePath) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (fileQueues.get(filePath) === next) {
      fileQueues.delete(filePath);
    }
  });
  fileQueues.set(filePath, next);
  return next;
}

export function fixAuthFileName(file) {
  return String(file || '').replace(/\//g, '__').replace(/:/g, '-');
}

async function atomicWriteText(filePath, text, mode = 0o600) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  await fsp.writeFile(tmpPath, text, { encoding: 'utf8', mode });
  await fsp.rename(tmpPath, filePath);
}

function atomicWriteTextSync(filePath, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode });
  fs.renameSync(tmpPath, filePath);
}

export function isValidCredsObject(creds) {
  if (!creds || typeof creds !== 'object') return false;
  return Boolean(creds.noiseKey && creds.signedIdentityKey && creds.signedPreKey);
}

export function isRegisteredCreds(creds) {
  return isValidCredsObject(creds) && Boolean(creds.registered) && Boolean(creds.me?.id);
}

export function extractPhoneFromJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0].replace(/\D/g, '');
}

export function computeDeviceHash(creds) {
  if (!creds || typeof creds !== 'object') return '';
  const adv =
    typeof creds.advSecretKey === 'string'
      ? creds.advSecretKey
      : creds.advSecretKey
        ? JSON.stringify(creds.advSecretKey, BufferJSON.replacer)
        : '';
  const seed = adv || JSON.stringify({
    reg: creds.registrationId || '',
    id: creds.me?.id || '',
    sig: creds.signedIdentityKey?.public || '',
  }, BufferJSON.replacer);
  return crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 16);
}

export function deriveShortSessionId(creds, customSessionId = '') {
  const custom = String(customSessionId || '').trim();
  if (/^[a-zA-Z0-9_-]{3,40}$/.test(custom) && !isPortableSessionToken(custom)) {
    return custom;
  }
  const phone = extractPhoneFromJid(creds?.me?.id || '');
  const tail = phone ? phone.slice(-4) : 'dev';
  const hash = computeDeviceHash(creds).slice(0, 6) || crypto.randomBytes(3).toString('hex');
  return `anby-${tail}-${hash}`;
}

export function cleanSessionInput(raw) {
  return String(raw || '')
    .trim()
    .replace(/^[*`'"\s]+|[*`'"\s]+$/g, '');
}

export function isPortableSessionToken(raw) {
  const cleaned = cleanSessionInput(raw);
  return cleaned.toUpperCase().startsWith(SESSION_TOKEN_PREFIX);
}

export function encodePortableSession({ sessionId, creds, keys = {}, createdAt = Date.now() }) {
  if (!isRegisteredCreds(creds)) {
    throw new Error('Impossible de générer un SESSION_ID : aucune session WhatsApp enregistrée.');
  }
  const phone = extractPhoneFromJid(creds.me?.id || '');
  const jid = creds.me?.id || '';
  const deviceHash = computeDeviceHash(creds);
  const shortId = deriveShortSessionId(creds, sessionId);

  const compactKeys = {};
  for (const [filename, value] of Object.entries(keys || {})) {
    if (PORTABLE_KEY_PREFIXES.some((prefix) => filename.startsWith(prefix)) && value != null) {
      compactKeys[filename] = value;
    }
  }

  const payload = {
    v: 1,
    id: shortId,
    phone,
    jid,
    deviceHash,
    createdAt,
    creds,
    keys: compactKeys,
  };

  const json = JSON.stringify(payload, BufferJSON.replacer);
  const compressed = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
  return `${SESSION_TOKEN_PREFIX}${compressed.toString('base64url')}`;
}

export function decodePortableSession(rawToken) {
  const cleaned = cleanSessionInput(rawToken);
  if (!cleaned.toUpperCase().startsWith(SESSION_TOKEN_PREFIX)) {
    throw new Error(`Format SESSION_ID invalide (doit commencer par ${SESSION_TOKEN_PREFIX}).`);
  }
  const body = cleaned.slice(SESSION_TOKEN_PREFIX.length).replace(/\s+/g, '');
  if (!body) {
    throw new Error('SESSION_ID vide.');
  }

  let parsed;
  try {
    const gzBuf = Buffer.from(body, 'base64url');
    const jsonStr = zlib.gunzipSync(gzBuf).toString('utf8');
    parsed = JSON.parse(jsonStr, BufferJSON.reviver);
  } catch (err) {
    throw new Error(`SESSION_ID corrompu ou illisible : ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || !isRegisteredCreds(parsed.creds)) {
    throw new Error('SESSION_ID invalide : identifiants WhatsApp manquants ou non enregistrés.');
  }

  const deviceHash = parsed.deviceHash || computeDeviceHash(parsed.creds);
  const phone = parsed.phone || extractPhoneFromJid(parsed.creds.me?.id || '');
  const jid = parsed.jid || parsed.creds.me?.id || '';
  const sessionId = deriveShortSessionId(parsed.creds, parsed.id);

  return {
    v: parsed.v || 1,
    sessionId,
    phone,
    jid,
    deviceHash,
    createdAt: parsed.createdAt || Date.now(),
    creds: parsed.creds,
    keys: parsed.keys && typeof parsed.keys === 'object' ? parsed.keys : {},
  };
}

function readAuthJsonSync(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw, BufferJSON.reviver);
}

export function readCurrentCredsSync(authDir) {
  const credsPath = path.join(authDir, 'creds.json');
  const bakPath = path.join(authDir, 'creds.json.bak');

  for (const p of [credsPath, bakPath]) {
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = readAuthJsonSync(p);
      if (isValidCredsObject(parsed)) {
        return { creds: parsed, fromBackup: p === bakPath };
      }
    } catch {
      // try next
    }
  }
  return { creds: null, fromBackup: false };
}

function collectAuthKeysSync(authDir, { portableOnly = false } = {}) {
  if (!fs.existsSync(authDir)) return {};
  const entries = fs.readdirSync(authDir);
  const prefixes = portableOnly ? PORTABLE_KEY_PREFIXES : AUTH_FILE_PREFIXES;
  const result = {};

  const sorted = entries
    .filter((name) => name.endsWith('.json') && prefixes.some((p) => name.startsWith(p)))
    .sort();

  for (const name of sorted) {
    try {
      const parsed = readAuthJsonSync(path.join(authDir, name));
      if (parsed && typeof parsed === 'object') {
        result[name] = parsed;
      }
    } catch {
      // ignore corrupted non-critical key file
    }
  }
  return result;
}

function clearAuthDirFilesSync(authDir) {
  if (!fs.existsSync(authDir)) return;
  for (const name of fs.readdirSync(authDir)) {
    if (
      name === 'creds.json' ||
      name === 'creds.json.bak' ||
      (name.endsWith('.json') && AUTH_FILE_PREFIXES.some((p) => name.startsWith(p)))
    ) {
      try {
        fs.unlinkSync(path.join(authDir, name));
      } catch {
        // ignore
      }
    }
  }
}

export function writeSessionFilesToAuthDirSync(authDir, { creds, keys = {} }, { cleanExisting = false } = {}) {
  fs.mkdirSync(authDir, { recursive: true });
  if (cleanExisting) {
    clearAuthDirFilesSync(authDir);
  }
  const serializedCreds = JSON.stringify(creds, BufferJSON.replacer);
  atomicWriteTextSync(path.join(authDir, 'creds.json'), serializedCreds, 0o600);
  atomicWriteTextSync(path.join(authDir, 'creds.json.bak'), serializedCreds, 0o600);

  for (const [rawName, val] of Object.entries(keys || {})) {
    if (!val || typeof val !== 'object') continue;
    const safeName = fixAuthFileName(rawName.endsWith('.json') ? rawName : `${rawName}.json`);
    if (!AUTH_FILE_PREFIXES.some((p) => safeName.startsWith(p))) continue;
    atomicWriteTextSync(path.join(authDir, safeName), JSON.stringify(val, BufferJSON.replacer), 0o600);
  }
}

/**
 * Exporte la session active depuis authDir vers SQLite et/ou un fichier texte,
 * et retourne le short ID ainsi que le SESSION_ID portable (ANBY~...).
 */
export function exportSessionFromAuthDir(
  authDir,
  { memory = null, customSessionId = '', sessionFilePath = '', status = 'active' } = {}
) {
  const { creds } = readCurrentCredsSync(authDir);
  if (!isRegisteredCreds(creds)) {
    throw new Error('Aucune session WhatsApp enregistrée trouvée dans auth_info.');
  }

  const deviceHash = computeDeviceHash(creds);
  const existingByHash = memory?.getWhatsappSessionByDeviceHash?.(deviceHash) || null;
  const sessionId = deriveShortSessionId(creds, customSessionId || existingByHash?.session_id || '');
  const phone = extractPhoneFromJid(creds.me?.id || '');
  const jid = creds.me?.id || '';

  const allKeys = collectAuthKeysSync(authDir, { portableOnly: false });
  const portableToken = encodePortableSession({
    sessionId,
    creds,
    keys: allKeys,
    createdAt: existingByHash?.created_at || Date.now(),
  });

  if (memory?.saveWhatsappSession) {
    memory.saveWhatsappSession({
      sessionId,
      phone,
      jid,
      deviceHash,
      portableToken,
      credsJson: JSON.stringify(creds, BufferJSON.replacer),
      keysJson: JSON.stringify(allKeys, BufferJSON.replacer),
      status,
      lastConnectedAt: Date.now(),
    });
  }

  if (sessionFilePath) {
    const fileBody = [
      `# Anby WhatsApp Session Backup (ne pas partager)`,
      `SESSION_SHORT_ID=${sessionId}`,
      `PHONE=${phone}`,
      `JID=${jid}`,
      `UPDATED_AT=${new Date().toISOString()}`,
      `SESSION_ID=${portableToken}`,
      '',
    ].join('\n');
    atomicWriteTextSync(sessionFilePath, fileBody, 0o600);
  }

  return {
    sessionId,
    portableToken,
    phone,
    jid,
    deviceHash,
    isNew: !existingByHash,
  };
}

/**
 * Restaure une session dans authDir depuis :
 *  - un token portable ANBY~...
 *  - un ID court enregistré dans SQLite (ex: anby-8136-a3f19c)
 *  - 'latest' / 'auto' (dernière session enregistrée dans SQLite)
 */
export function restoreSessionToAuthDir(sessionInput, authDir, { memory = null, force = false } = {}) {
  const cleaned = cleanSessionInput(sessionInput);
  if (!cleaned) {
    throw new Error('SESSION_ID manquant.');
  }

  let resolved = null;
  let source = 'portable';
  let portableToken = '';

  if (isPortableSessionToken(cleaned)) {
    resolved = decodePortableSession(cleaned);
    portableToken = cleaned;
  } else {
    if (!memory) {
      throw new Error(`Impossible de résoudre l'ID court "${cleaned}" sans base SQLite.`);
    }
    const row =
      cleaned.toLowerCase() === 'latest' || cleaned.toLowerCase() === 'auto'
        ? memory.getLatestWhatsappSession()
        : memory.getWhatsappSession(cleaned);

    if (!row) {
      throw new Error(
        `Session "${cleaned}" introuvable dans la base locale. Utilise le token complet ANBY~... si la base a été réinitialisée.`
      );
    }
    source = 'sqlite';
    if (row.creds_json) {
      const creds = JSON.parse(row.creds_json, BufferJSON.reviver);
      if (!isRegisteredCreds(creds)) {
        throw new Error(`Session "${row.session_id}" corrompue en base locale.`);
      }
      const keys = row.keys_json ? JSON.parse(row.keys_json, BufferJSON.reviver) : {};
      resolved = {
        sessionId: row.session_id,
        phone: row.phone || extractPhoneFromJid(creds.me?.id || ''),
        jid: row.jid || creds.me?.id || '',
        deviceHash: row.device_hash || computeDeviceHash(creds),
        creds,
        keys,
      };
      portableToken = row.portable_token || encodePortableSession(resolved);
    } else if (row.portable_token) {
      resolved = decodePortableSession(row.portable_token);
      portableToken = row.portable_token;
    } else {
      throw new Error(`Session "${row.session_id}" vide en base locale.`);
    }
  }

  const { creds: currentCreds } = readCurrentCredsSync(authDir);
  const currentHash = isRegisteredCreds(currentCreds) ? computeDeviceHash(currentCreds) : '';

  if (!force && currentHash && currentHash === resolved.deviceHash) {
    return {
      restored: false,
      reason: 'already_active',
      source,
      sessionId: resolved.sessionId,
      phone: resolved.phone,
      jid: resolved.jid,
      deviceHash: resolved.deviceHash,
      portableToken: portableToken || encodePortableSession(resolved),
    };
  }

  const isDifferentDevice = Boolean(currentHash && currentHash !== resolved.deviceHash);
  writeSessionFilesToAuthDirSync(
    authDir,
    { creds: resolved.creds, keys: resolved.keys },
    { cleanExisting: force || isDifferentDevice }
  );

  if (memory?.saveWhatsappSession) {
    memory.saveWhatsappSession({
      sessionId: resolved.sessionId,
      phone: resolved.phone,
      jid: resolved.jid,
      deviceHash: resolved.deviceHash,
      portableToken: portableToken || encodePortableSession(resolved),
      credsJson: JSON.stringify(resolved.creds, BufferJSON.replacer),
      keysJson: JSON.stringify(resolved.keys || {}, BufferJSON.replacer),
      status: 'restored',
      lastConnectedAt: Date.now(),
    });
  }

  return {
    restored: true,
    reason: isDifferentDevice ? 'switched_session' : 'restored',
    source,
    sessionId: resolved.sessionId,
    phone: resolved.phone,
    jid: resolved.jid,
    deviceHash: resolved.deviceHash,
    portableToken: portableToken || encodePortableSession(resolved),
  };
}

/**
 * Répare automatiquement auth_info/creds.json s'il a été corrompu (ex: arrêt brutal de Termux)
 * en utilisant creds.json.bak ou la sauvegarde SQLite la plus récente.
 */
export function tryAutoRecoverCorruptedAuth(authDir, { memory = null } = {}) {
  const credsPath = path.join(authDir, 'creds.json');
  const bakPath = path.join(authDir, 'creds.json.bak');
  const hasCredsFile = fs.existsSync(credsPath);
  const hasBakFile = fs.existsSync(bakPath);

  if (!hasCredsFile && !hasBakFile) {
    return { recovered: false, reason: 'empty' };
  }

  if (hasCredsFile) {
    try {
      const parsed = readAuthJsonSync(credsPath);
      if (isValidCredsObject(parsed)) {
        return { recovered: false, reason: 'healthy' };
      }
    } catch {
      // creds.json corrompu -> on tente la récupération
    }
  }

  if (hasBakFile) {
    try {
      const bakParsed = readAuthJsonSync(bakPath);
      if (isValidCredsObject(bakParsed)) {
        atomicWriteTextSync(credsPath, JSON.stringify(bakParsed, BufferJSON.replacer), 0o600);
        return { recovered: true, source: 'creds.json.bak' };
      }
    } catch {
      // bak corrompu aussi
    }
  }

  if (memory?.getLatestWhatsappSession) {
    const latest = memory.getLatestWhatsappSession();
    if (latest?.session_id) {
      const res = restoreSessionToAuthDir(latest.session_id, authDir, { memory, force: true });
      if (res.restored) {
        return { recovered: true, source: `sqlite:${res.sessionId}`, sessionId: res.sessionId };
      }
    }
  }

  return { recovered: false, reason: 'unrecoverable' };
}

/**
 * État d'authentification multi-fichiers résilient (écritures atomiques + sauvegarde creds.json.bak).
 * Compatible avec makeWASocket({ auth: state }) de Baileys tout en protégeant Termux contre
 * la corruption de creds.json lors d'un arrêt brutal.
 */
export async function useResilientAuthState(folder) {
  await fsp.mkdir(folder, { recursive: true });

  const writeData = async (data, file) => {
    const safeName = fixAuthFileName(file);
    const filePath = path.join(folder, safeName);
    return withFileLock(filePath, async () => {
      const payload = JSON.stringify(data, BufferJSON.replacer);
      await atomicWriteText(filePath, payload, 0o600);
      if (safeName === 'creds.json' && isValidCredsObject(data)) {
        await atomicWriteText(path.join(folder, 'creds.json.bak'), payload, 0o600);
      }
    });
  };

  const readData = async (file) => {
    const safeName = fixAuthFileName(file);
    const filePath = path.join(folder, safeName);
    return withFileLock(filePath, async () => {
      try {
        const raw = await fsp.readFile(filePath, { encoding: 'utf8' });
        return JSON.parse(raw, BufferJSON.reviver);
      } catch {
        if (safeName === 'creds.json') {
          try {
            const bakRaw = await fsp.readFile(path.join(folder, 'creds.json.bak'), { encoding: 'utf8' });
            const parsedBak = JSON.parse(bakRaw, BufferJSON.reviver);
            if (isValidCredsObject(parsedBak)) {
              await atomicWriteText(filePath, bakRaw, 0o600);
              return parsedBak;
            }
          } catch {
            return null;
          }
        }
        return null;
      }
    });
  };

  const removeData = async (file) => {
    const filePath = path.join(folder, fixAuthFileName(file));
    return withFileLock(filePath, async () => {
      try {
        await fsp.unlink(filePath);
      } catch {
        // ignore missing
      }
    });
  };

  const creds = (await readData('creds.json')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}.json`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const file = `${category}-${id}.json`;
              tasks.push(value ? writeData(value, file) : removeData(file));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => writeData(creds, 'creds.json'),
  };
}
