import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

import { config } from './config.js';
import { createLogger } from './utils/logger.js';
import { formatWhatsAppBold } from './utils/json.js';
import { MemoryStore } from './db/memory.js';
import {
  exportSessionFromAuthDir,
  isRegisteredCreds,
  readCurrentCredsSync,
  restoreSessionToAuthDir,
  tryAutoRecoverCorruptedAuth,
  useResilientAuthState,
} from './auth/sessionManager.js';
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

function printSessionBanner({ sessionId, portableToken, phone, sessionFile }) {
  console.log('\n==========================================');
  console.log('🔐 SESSION ANBY PRÊTE (reconnexion sans ré-appairer)');
  console.log(`• ID court   : ${sessionId}`);
  if (phone) console.log(`• Numéro     : +${phone}`);
  if (sessionFile) console.log(`• Fichier    : ${sessionFile}`);
  console.log(`• SESSION_ID : ${portableToken}`);
  console.log('Pour reconnecter après déconnexion Termux (tant que l’appareil reste connecté sur WhatsApp) :');
  console.log(`  npm start -- --session ${sessionId}`);
  console.log('Ou sur un nouveau Termux / dossier, mets dans .env :');
  console.log('  SESSION_ID=<le token ANBY~... ci-dessus>');
  console.log('==========================================\n');
}

async function prepareSessionBeforeStart(memory) {
  const recovered = tryAutoRecoverCorruptedAuth(config.authDir, { memory });
  if (recovered.recovered) {
    log.info(`Session auth_info récupérée automatiquement depuis ${recovered.source}.`);
  }

  if (config.sessionId && !process.argv.includes('--pairing') && !process.argv.includes('--qr')) {
    const res = restoreSessionToAuthDir(config.sessionId, config.authDir, {
      memory,
      force: config.forceSessionRestore,
    });
    if (res.restored) {
      log.info(`Session "${res.sessionId}" (+${res.phone || '?'}) restaurée dans auth_info depuis ${res.source}.`);
    } else {
      log.info(`Session "${res.sessionId}" déjà active dans auth_info.`);
    }
    return;
  }

  if (config.authMode === 'session') {
    const { creds } = readCurrentCredsSync(config.authDir);
    if (isRegisteredCreds(creds)) return;

    const saved = memory.listWhatsappSessions(10);
    if (process.stdin.isTTY) {
      if (saved.length > 0) {
        console.log('\nSessions enregistrées localement :');
        for (const s of saved) {
          console.log(`  - ${s.session_id} (+${s.phone || '?'}) [${s.status}]`);
        }
      }
      const input = await askQuestion('Colle ton SESSION_ID (ANBY~..., ID court ou "latest") : ');
      if (!input) {
        throw new Error('Aucun SESSION_ID fourni.');
      }
      const res = restoreSessionToAuthDir(input, config.authDir, { memory, force: true });
      log.info(`Session "${res.sessionId}" restaurée depuis ${res.source}.`);
    } else {
      const res = restoreSessionToAuthDir('latest', config.authDir, { memory, force: true });
      log.info(`Session "${res.sessionId}" restaurée automatiquement (latest).`);
    }
  }
}

async function bootstrap() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.authDir, { recursive: true });
  fs.mkdirSync(config.stickersDir, { recursive: true });

  const dbPath = path.join(config.dataDir, 'anby.db');
  const memory = new MemoryStore(dbPath);

  if (config.listSessionsOnly) {
    const rows = memory.listWhatsappSessions(50);
    if (!rows.length) {
      console.log('Aucune session WhatsApp sauvegardée.');
    } else {
      console.log('Sessions WhatsApp sauvegardées :');
      for (const r of rows) {
        const dt = r.last_connected_at ? new Date(r.last_connected_at).toISOString() : '—';
        console.log(`• ${r.session_id} | +${r.phone || '?'} | ${r.status} | maj: ${dt}`);
      }
    }
    memory.close();
    process.exit(0);
  }

  if (config.exportSessionOnly) {
    tryAutoRecoverCorruptedAuth(config.authDir, { memory });
    const { creds } = readCurrentCredsSync(config.authDir);
    if (isRegisteredCreds(creds)) {
      const exported = exportSessionFromAuthDir(config.authDir, {
        memory,
        customSessionId: config.sessionName,
        sessionFilePath: config.sessionFile,
      });
      printSessionBanner({ ...exported, sessionFile: config.sessionFile });
    } else {
      const latest = memory.getLatestWhatsappSession();
      if (!latest?.portable_token) {
        log.error('Aucune session enregistrée trouvée (ni dans auth_info/, ni dans anby.db).');
        memory.close();
        process.exit(1);
      }
      printSessionBanner({
        sessionId: latest.session_id,
        portableToken: latest.portable_token,
        phone: latest.phone,
        sessionFile: config.sessionFile,
      });
    }
    memory.close();
    process.exit(0);
  }

  validateStartupConfig();
  await prepareSessionBeforeStart(memory);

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
  let credsSyncTimer = null;
  let pairingRequested = false;
  let sessionAnnounced = false;
  let activeSessionId = '';
  let badSessionRecoveryTried = false;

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
    if (credsSyncTimer) {
      clearTimeout(credsSyncTimer);
      credsSyncTimer = null;
    }

    const { state, saveCreds } = await useResilientAuthState(config.authDir);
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

    sock.ev.on('creds.update', async () => {
      await saveCreds();
      if (sock.authState?.creds?.registered) {
        if (credsSyncTimer) clearTimeout(credsSyncTimer);
        credsSyncTimer = setTimeout(() => {
          credsSyncTimer = null;
          try {
            const exported = exportSessionFromAuthDir(config.authDir, {
              memory,
              customSessionId: config.sessionName,
              sessionFilePath: config.sessionFile,
              status: 'active',
            });
            activeSessionId = exported.sessionId;
          } catch {
            // ignore transient snapshot errors
          }
        }, 1500);
      }
    });

    // Authentification par code d'appairage (idéal sur Termux)
    if (config.authMode === 'pairing' && !sock.authState.creds.registered && !pairingRequested) {
      let phone = config.pairingPhoneNumber;
      if (!phone && process.stdin.isTTY) {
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
        log.error('Numéro invalide pour le pairing code. Relance avec --qr, --session <ID> ou corrige PAIRING_PHONE_NUMBER.');
      }
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && config.authMode !== 'pairing' && !sock.authState.creds.registered) {
        console.log('\nScannez ce QR code avec WhatsApp > Appareils connectés :\n');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        reconnectAttempt = 0;
        badSessionRecoveryTried = false;
        reminderScheduler.start();

        let exported = null;
        try {
          exported = exportSessionFromAuthDir(config.authDir, {
            memory,
            customSessionId: config.sessionName,
            sessionFilePath: config.sessionFile,
            status: 'active',
          });
          activeSessionId = exported.sessionId;
        } catch (err) {
          log.warn(`Export SESSION_ID ignoré : ${err.message}`);
        }

        log.info(
          `✅ ${config.botName} est en ligne !${exported ? ` (Session ID: ${exported.sessionId})` : ''} (Mémoire SQLite + Lower Tower DB actifs.)`
        );

        if (exported && !sessionAnnounced && (exported.isNew || pairingRequested)) {
          sessionAnnounced = true;
          printSessionBanner({ ...exported, sessionFile: config.sessionFile });

          if (config.sendSessionToSelf) {
            const targetJid = config.motherNumber
              ? `${config.motherNumber}@s.whatsapp.net`
              : sock.user?.id || '';
            if (targetJid) {
              try {
                const infoText = [
                  `🔐 Session ${config.botName} enregistrée`,
                  `• ID court : ${exported.sessionId}`,
                  `• Numéro : +${exported.phone || '?'}`,
                  `• Reconnexion Termux : npm start -- --session ${exported.sessionId}`,
                  `• Ou mets SESSION_ID=... dans .env (ci-dessous). Tant que cet appareil reste connecté dans WhatsApp, tu peux le reconnecter sans ré-appairer.`,
                ].join('\n');
                const finalInfo = config.alwaysBold ? formatWhatsAppBold(infoText) : infoText;
                const sentInfo = await sock.sendMessage(targetJid, { text: finalInfo });
                botTracker.record(sentInfo, targetJid, finalInfo);

                const sentToken = await sock.sendMessage(targetJid, { text: exported.portableToken });
                botTracker.record(sentToken, targetJid, exported.portableToken);
              } catch (err) {
                log.warn(`Envoi auto du SESSION_ID en DM ignoré : ${err.message}`);
              }
            }
          }
        }
      } else if (connection === 'close') {
        if (pairingTimer) {
          clearTimeout(pairingTimer);
          pairingTimer = null;
        }
        if (credsSyncTimer) {
          clearTimeout(credsSyncTimer);
          credsSyncTimer = null;
        }
        currentSock = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        const restartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const badSession = statusCode === DisconnectReason.badSession || statusCode === 500;
        const connReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;

        log.warn(`Connexion fermée (code=${statusCode ?? 'inconnu'}). Reconnexion: ${!loggedOut}`);

        if (!loggedOut) {
          if (activeSessionId) {
            memory.updateWhatsappSessionStatus(activeSessionId, 'disconnected');
          }
          if (badSession && !badSessionRecoveryTried) {
            badSessionRecoveryTried = true;
            const fallbackId = config.sessionId || activeSessionId || 'latest';
            try {
              const rec = restoreSessionToAuthDir(fallbackId, config.authDir, { memory, force: true });
              log.warn(`Session corrompue (500) -> restauration depuis ${rec.source} (${rec.sessionId})...`);
            } catch (err) {
              log.warn(`Restauration post-500 impossible : ${err.message}`);
            }
          }

          reconnectAttempt += 1;
          const delayMs = restartRequired
            ? 500
            : connReplaced
              ? 10_000
              : Math.min(3000 * Math.pow(1.5, reconnectAttempt - 1), 30_000);
          setTimeout(startSocket, delayMs);
        } else {
          if (activeSessionId) {
            memory.updateWhatsappSessionStatus(activeSessionId, 'logged_out');
          }
          reminderScheduler.stop();
          log.error(
            `Session déconnectée (401). Si l'appareil est encore connecté dans WhatsApp, reconnecte avec : npm start -- --session ${config.sessionId || activeSessionId || '<SESSION_ID>'}. Si l'appareil a été supprimé sur WhatsApp, relance avec --pairing ou --qr.`
          );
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
