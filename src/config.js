import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDualGeminiPools } from './gemini/keyRotator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  return ['1', 'true', 'yes', 'oui', 'on'].includes(String(value).trim().toLowerCase());
}

function parseIntSafe(value, defaultValue, min = 0) {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n) || n < min) return defaultValue;
  return n;
}

function parseList(value, lower = false) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((s) => (lower ? s.trim().toLowerCase() : s.trim()))
    .filter(Boolean);
}

function filterValidKeys(rawList) {
  return [...new Set(
    rawList
      .map((k) => String(k || '').trim())
      .filter((k) => k.length > 0 && !k.startsWith('VOTRE_CLE_GEMINI') && !/^key\d+$/i.test(k))
  )];
}

function loadGeminiPoolsFromEnv() {
  const chatNumbered = [];
  for (let i = 1; i <= 5; i++) chatNumbered.push(process.env[`GEMINI_CHAT_API_KEY_${i}`]);
  const chatCsv = parseList(process.env.GEMINI_CHAT_API_KEYS);

  const learnNumbered = [];
  for (let i = 1; i <= 5; i++) learnNumbered.push(process.env[`GEMINI_LEARN_API_KEY_${i}`]);
  const learnCsv = parseList(process.env.GEMINI_LEARN_API_KEYS);

  const genericNumbered = [];
  for (let i = 1; i <= 10; i++) genericNumbered.push(process.env[`GEMINI_API_KEY_${i}`]);
  const genericCsv = parseList(process.env.GEMINI_API_KEYS);

  return buildDualGeminiPools({
    chatKeys: filterValidKeys([...chatNumbered, ...chatCsv]),
    learnKeys: filterValidKeys([...learnNumbered, ...learnCsv]),
    allKeys: filterValidKeys([...genericNumbered, ...genericCsv]),
  });
}

function loadLowerTowerAdmins(motherNumber) {
  const list = [];
  if (process.env.LOWER_TOWER_ADMINS_JSON) {
    try {
      const parsed = JSON.parse(process.env.LOWER_TOWER_ADMINS_JSON);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item?.phone && item?.password) list.push(item);
        }
      }
    } catch {
      // ignore invalid JSON here, logged on init if needed
    }
  }
  const singlePhone = (process.env.LOWER_TOWER_ADMIN_PHONE || '').replace(/\D/g, '');
  const singlePassword = process.env.LOWER_TOWER_ADMIN_PASSWORD || '';
  if (singlePhone && singlePassword) {
    list.unshift({
      whatsapp_phone: motherNumber || singlePhone,
      phone: singlePhone,
      password: singlePassword,
    });
  }
  return list;
}

function readCliValue(argv, names) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    for (const name of names) {
      if (arg === name) {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) return { present: true, value: next.trim() };
        return { present: true, value: '' };
      }
      if (arg.startsWith(`${name}=`)) {
        return { present: true, value: arg.slice(name.length + 1).trim() };
      }
    }
  }
  return { present: false, value: '' };
}

export function loadConfig(overrides = {}) {
  const resolveDir = (envVal, fallback) =>
    path.isAbsolute(envVal || '') ? envVal : path.resolve(ROOT_DIR, envVal || fallback);

  const argv = process.argv.slice(2);
  const sessionArg = readCliValue(argv, ['--session', '--session-id']);
  const sessionNameArg = readCliValue(argv, ['--session-name']);

  const authModeFlag = argv.includes('--pairing')
    ? 'pairing'
    : argv.includes('--qr')
      ? 'qr'
      : sessionArg.present
        ? 'session'
        : null;

  const dataDir = resolveDir(process.env.DATA_DIR, './data');
  const sessionId = sessionArg.value || (process.env.SESSION_ID || '').trim();
  const sessionName = sessionNameArg.value || (process.env.SESSION_NAME || '').trim();

  const motherNumber = (process.env.MOTHER_NUMBER || '').replace(/\D/g, '');
  const secondOwner = (process.env.SECOND_OWNER_NUMBER || '').replace(/\D/g, '');
  const extraOwners = parseList(process.env.OWNER_NUMBERS).map((n) => n.replace(/\D/g, '')).filter(Boolean);
  const owners = [...new Set([motherNumber, secondOwner, ...extraOwners].filter(Boolean))];

  const pools = overrides.geminiPools ?? loadGeminiPoolsFromEnv();

  return {
    rootDir: ROOT_DIR,
    geminiChatKeys: overrides.geminiChatKeys ?? pools.chatKeys,
    geminiLearnKeys: overrides.geminiLearnKeys ?? pools.learnKeys,
    geminiPoolsStrictlySeparated: pools.strictlySeparated,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    geminiLearnerModel: process.env.GEMINI_LEARNER_MODEL || process.env.GEMINI_MODEL || 'gemini-2.5-flash',

    botName: process.env.BOT_NAME || 'Anby',
    prefix: process.env.BOT_PREFIX || '!',
    authMode: authModeFlag || (process.env.AUTH_MODE || 'pairing').toLowerCase(),
    pairingPhoneNumber: (process.env.PAIRING_PHONE_NUMBER || '').replace(/\D/g, ''),
    sessionId,
    sessionName,
    forceSessionRestore: argv.includes('--restore-session') || argv.includes('--force-session') || parseBool(process.env.FORCE_SESSION_RESTORE, false),
    sendSessionToSelf: parseBool(process.env.SEND_SESSION_TO_SELF, true),
    exportSessionOnly: argv.includes('--export-session'),
    listSessionsOnly: argv.includes('--sessions'),
    sessionFile: process.env.SESSION_FILE
      ? resolveDir(process.env.SESSION_FILE, './data/session_id.txt')
      : path.join(dataDir, 'session_id.txt'),

    motherNumber,
    owners,
    ownerNumbers: owners,
    updateBy: process.env.UPDATE_BY || 'L. Lycoris',

    // Base de données Lower Tower (Supabase — identique à lower-tower-site)
    supabaseUrl:
      process.env.SUPABASE_URL || 'https://c--78d2ee04-65bf-4449-83c5-e86ab1b3ab3b-prod.lovable.cloud',
    supabasePublishableKey:
      process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_UAOU2QRrNArMicrzAG196Q_2KB6meA9',
    lowerTowerAdmins: overrides.lowerTowerAdmins ?? loadLowerTowerAdmins(motherNumber),
    allowAssistedTransfer: parseBool(process.env.ALLOW_ASSISTED_TRANSFER, true),

    allowDm: parseBool(process.env.ALLOW_DM, true),
    respondToSelf: parseBool(process.env.RESPOND_TO_SELF, true),
    alwaysBold: parseBool(process.env.ALWAYS_BOLD, true),
    passiveListen: parseBool(process.env.PASSIVE_LISTEN, true),
    triggerNames: parseList(process.env.TRIGGER_NAMES || 'anby', true),
    contextMessageLimit: parseIntSafe(process.env.CONTEXT_MESSAGE_LIMIT, 25, 4),
    learnEveryNMessages: parseIntSafe(process.env.LEARN_EVERY_N_MESSAGES, 12, 3),
    summarizeThreshold: parseIntSafe(process.env.SUMMARIZE_THRESHOLD, 40, 15),

    stickerPack: process.env.STICKER_PACK || 'Anby Lycoris • C-2',
    stickerAuthor: process.env.STICKER_AUTHOR || 'Anby Lycoris • C-2',
    autoStickers: parseBool(process.env.AUTO_STICKERS, true),
    stickerEveryMessage: parseBool(process.env.STICKER_EVERY_MESSAGE, true),

    keyRateLimitCooldownMs: parseIntSafe(process.env.KEY_RATE_LIMIT_COOLDOWN_SEC, 65, 5) * 1000,
    keyErrorCooldownMs: parseIntSafe(process.env.KEY_ERROR_COOLDOWN_SEC, 15, 2) * 1000,
    keyInvalidCooldownMs: parseIntSafe(process.env.KEY_INVALID_COOLDOWN_SEC, 3600, 60) * 1000,

    timezone: process.env.TIMEZONE || 'Africa/Douala',
    reminderCheckIntervalMs: parseIntSafe(process.env.REMINDER_CHECK_INTERVAL_SEC, 30, 5) * 1000,
    maxDocTextBytes: parseIntSafe(process.env.MAX_DOC_TEXT_BYTES, 30_000, 1000),
    maxPdfBytes: parseIntSafe(process.env.MAX_PDF_BYTES, 8 * 1024 * 1024, 100_000),

    dataDir,
    authDir: resolveDir(process.env.AUTH_DIR, './auth_info'),
    stickersDir: resolveDir(process.env.STICKERS_DIR, './stickers'),
    logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
    ...overrides,
  };
}

export const config = loadConfig();
