import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

import { config } from './config.js';
import { createLogger } from './utils/logger.js';
import { MemoryStore } from './db/memory.js';
import { GeminiKeyRotator } from './gemini/keyRotator.js';
import { GeminiClient } from './gemini/client.js';
import { AdaptiveLearner } from './ai/learner.js';
import { LowerTowerClient } from './lowerTower/client.js';
import { StickerLibrary } from './tools/stickers.js';
import { TaskReminderScheduler } from './tools/tasks.js';
import { createBotOutgoingTracker, createMessageHandler } from './bot/handler.js';

const log = createLogger('anby-main', config.logLevel);
const startedAt = Date.now();

function askQuestion(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function validateStartupConfig() {
  if (!config.geminiChatKeys?.length || !config.geminiLearnKeys?.length) {
    log.error('Aucune clé API Gemini configurée !');
    log.error('Copie .env.example en .env et renseigne 10 clés : GEMINI_CHAT_API_KEY_1..5 et GEMINI_LEARN_API_KEY_1..5.');
    process.exit(1);
  }
  if (config.geminiChatKeys.length < 5 || config.geminiLearnKeys.length < 5 || !config.geminiPoolsStrictlySeparated) {
    log.warn(
      `Pools Gemini : ${config.geminiChatKeys.length} clé(s) conversation, ${config.geminiLearnKeys.length} clé(s) apprentissage (10 clés distinctes 5+5 recommandées).`
    );
  } else {
    log.info('Rotation Gemini initialisée : 5 clés conversations + 5 clés apprentissage (strictement séparées).');
  }
}

async function bootstrap() {
  validateStartupConfig();

  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.authDir, { recursive: true });
  fs.mkdirSync(config.stickersDir, { recursive: true });

  const dbPath = path.join(config.dataDir, 'anby.db');
  const memory = new MemoryStore(dbPath);

  const chatRotator = new GeminiKeyRotator(config.geminiChatKeys, {
    poolName: 'chat',
    rateLimitCooldownMs: config.keyRateLimitCooldownMs,
    errorCooldownMs: config.keyErrorCooldownMs,
    invalidCooldownMs: config.keyInvalidCooldownMs,
  });
  const learnRotator = new GeminiKeyRotator(config.geminiLearnKeys, {
    poolName: 'learn',
    rateLimitCooldownMs: config.keyRateLimitCooldownMs,
    errorCooldownMs: config.keyErrorCooldownMs,
    invalidCooldownMs: config.keyInvalidCooldownMs,
  });

  const gemini = new GeminiClient(
    { chatRotator, learnerRotator: learnRotator },
    { model: config.geminiModel, learnerModel: config.geminiLearnerModel }
  );

  const learner = new AdaptiveLearner({
    memory,
    gemini,
    learnEveryN: config.learnEveryNMessages,
    summarizeThreshold: config.summarizeThreshold,
  });

  const lowerTower = new LowerTowerClient({
    supabaseUrl: config.supabaseUrl,
    supabaseKey: config.supabasePublishableKey,
    admins: config.lowerTowerAdmins,
    memory,
    allowAssistedTransfer: config.allowAssistedTransfer,
    updateBy: config.updateBy,
  });
  await lowerTower.init();

  const stickerLibrary = new StickerLibrary({
    stickersDir: config.stickersDir,
    memory,
    packName: config.stickerPack,
    authorName: config.stickerAuthor,
    tmpDir: path.join(config.dataDir, 'tmp'),
  });

  const botTracker = createBotOutgoingTracker(memory);
  const processedIncomingIds = new Set();

  const handleMessage = createMessageHandler({
    config,
    memory,
    chatRotator,
    learnRotator,
    gemini,
    learner,
    lowerTower,
    stickerLibrary,
    botTracker,
    startedAt,
  });

  let currentSock = null;
  let reconnectAttempt = 0;
  let pairingTimer = null;
  let pairingRequested = false;

  const reminderScheduler = new TaskReminderScheduler({
    memory,
    getSocket: () => currentSock,
    stickerLibrary,
    alwaysBold: config.alwaysBold,
    onBotMessageSent: (sentMsg, chatId, text) => botTracker.record(sentMsg, chatId, text),
    intervalMs: config.reminderCheckIntervalMs,
    timezone: config.timezone,
  });

  async function startSocket() {
    if (pairingTimer) {
      clearTimeout(pairingTimer);
      pairingTimer = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
      log.info(`Version WhatsApp Web : v${version.join('.')} (latest: ${latest.isLatest})`);
    } catch {
      log.warn('Impossible de récupérer la dernière version Baileys, utilisation par défaut.');
    }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    currentSock = sock;

    sock.ev.on('creds.update', saveCreds);

    // Authentification par code d'appairage (idéal sur Termux)
    if (config.authMode === 'pairing' && !sock.authState.creds.registered && !pairingRequested) {
      let phone = config.pairingPhoneNumber;
      if (!phone) {
        phone = (await askQuestion('Numéro WhatsApp du bot (avec indicatif pays, sans + ni espaces, ex: 2376XXXXXXXX) : ')).replace(
          /\D/g,
          ''
        );
      }
      if (phone.length >= 7) {
        pairingRequested = true;
        pairingTimer = setTimeout(async () => {
          pairingTimer = null;
          try {
            const code = await sock.requestPairingCode(phone);
            const pretty = code?.match(/.{1,4}/g)?.join('-') || code;
            console.log('\n==========================================');
            console.log(`🔑 CODE D’APPAIRAGE WHATSAPP : ${pretty}`);
            console.log('WhatsApp > Appareils connectés > Connecter un appareil');
            console.log('  > Connecter avec un numéro de téléphone');
            console.log('==========================================\n');
          } catch (err) {
            pairingRequested = false;
            log.error(`Échec demande de code d'appairage : ${err.message}`);
          }
        }, 3000);
      } else {
        log.error('Numéro invalide pour le pairing code. Relance avec --qr ou corrige PAIRING_PHONE_NUMBER.');
      }
    }

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && config.authMode !== 'pairing') {
        console.log('\nScannez ce QR code avec WhatsApp > Appareils connectés :\n');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        reconnectAttempt = 0;
        reminderScheduler.start();
        log.info(`✅ ${config.botName} est en ligne ! (Mémoire SQLite + Lower Tower DB actifs.)`);
      } else if (connection === 'close') {
        if (pairingTimer) {
          clearTimeout(pairingTimer);
          pairingTimer = null;
        }
        currentSock = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        log.warn(`Connexion fermée (code=${statusCode ?? 'inconnu'}). Reconnexion: ${!loggedOut}`);

        if (!loggedOut) {
          reconnectAttempt += 1;
          const delayMs = Math.min(3000 * Math.pow(1.5, reconnectAttempt - 1), 30_000);
          setTimeout(startSocket, delayMs);
        } else {
          reminderScheduler.stop();
          log.error('Session déconnectée. Supprime le dossier auth_info/ puis reconnecte le bot.');
        }
      }
    });

    const startupSec = Math.floor(startedAt / 1000);
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      for (const msg of messages || []) {
        const msgId = msg?.key?.id;
        if (msgId) {
          if (processedIncomingIds.has(msgId)) continue;
          processedIncomingIds.add(msgId);
          if (processedIncomingIds.size > 2000) {
            const oldest = processedIncomingIds.values().next().value;
            processedIncomingIds.delete(oldest);
          }
        }
        // Pour type === 'append', on ne traite que les messages récents du propre numéro (ignore l'historique de synchro)
        if (type === 'append') {
          if (!msg?.key?.fromMe) continue;
          const ts = Number(msg?.messageTimestamp || 0);
          if (ts < startupSec - 10) continue;
        }
        await handleMessage(sock, msg);
      }
    });
  }

  const shutdown = () => {
    log.info("Arrêt propre d'Anby...");
    try {
      reminderScheduler.stop();
      memory.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', (err) => log.error(`unhandledRejection: ${err?.message || err}`));
  process.on('uncaughtException', (err) => log.error(`uncaughtException: ${err?.message || err}`));

  await startSocket();
}

bootstrap().catch((err) => {
  log.error(`Erreur fatale au démarrage: ${err.message}`);
  process.exit(1);
});
