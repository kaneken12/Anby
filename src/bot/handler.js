import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { ANBY_MOODS, buildAnbySystemPrompt, REFUSAL_NO_MANA, REFUSAL_NOT_ADMIN } from '../persona/anby.js';
import { evaluateGroupPermissions } from '../tools/groupAdmin.js';
import { buildToolDeclarations, createToolHandler } from '../tools/declarations.js';
import { classifyIncomingDocument, extractUtf8Text } from '../tools/office.js';
import { evaluateTrigger, parseIncomingMessage, stripBotMention } from './triggers.js';
import { handleCommand } from './commands.js';
import {
  extractNumber,
  getBotIdentifiers,
  getSenderJid,
  isBotId,
  isGroupJid,
  resolveSenderPhone,
} from '../utils/jid.js';
import { formatWhatsAppBold, safeJson, sleep, toInt } from '../utils/json.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('handler');

/**
 * Suit les messages sortants du bot pour éviter toute boucle infinie
 * lorsque le bot est connecté sur le propre numéro de l'utilisateur.
 */
export function createBotOutgoingTracker(memory = null) {
  const sentIds = new Set();
  const recentTexts = new Map(); // chatId -> Array<{ text, ts }>

  const normalizeTxt = (t) => String(t || '').replace(/\*/g, '').trim();

  return {
    record(sentMsg, chatId = '', text = '') {
      const id = sentMsg?.key?.id;
      if (id) {
        sentIds.add(id);
        if (sentIds.size > 1500) {
          const oldest = sentIds.values().next().value;
          sentIds.delete(oldest);
        }
        memory?.recordBotSentMessage(id, chatId);
      }
      const clean = normalizeTxt(text);
      if (chatId && clean) {
        const now = Date.now();
        const arr = (recentTexts.get(chatId) || []).filter((x) => now - x.ts < 20_000);
        arr.push({ text: clean, ts: now });
        recentTexts.set(chatId, arr.slice(-10));
      }
    },

    hasMessageId(id) {
      if (!id) return false;
      return sentIds.has(id) || Boolean(memory?.hasBotSentMessage(id));
    },

    isEcho(baileysMsg, parsed) {
      const id = baileysMsg?.key?.id;
      if (id && this.hasMessageId(id)) return true;
      if (!baileysMsg?.key?.fromMe) return false;

      // Un sticker envoyé depuis le même compte (sans texte) est ignoré
      if (parsed?.media?.hasSticker && !parsed?.text) return true;

      const chatId = baileysMsg?.key?.remoteJid || '';
      const clean = normalizeTxt(parsed?.text);
      if (chatId && clean) {
        const now = Date.now();
        const arr = recentTexts.get(chatId) || [];
        if (arr.some((x) => now - x.ts < 20_000 && x.text === clean)) {
          return true;
        }
      }
      return false;
    },
  };
}

export function buildGeminiContents(recentMessages, currentUserText, currentImagePart = null) {
  const contents = [];

  const pushTurn = (role, parts) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };

  for (const m of recentMessages) {
    if (m.role === 'model') {
      pushTurn('model', [{ text: m.content }]);
    } else {
      pushTurn('user', [{ text: `[${m.sender_name}] ${m.content}` }]);
    }
  }

  const currentParts = [];
  if (currentUserText) currentParts.push({ text: currentUserText });
  if (currentImagePart) currentParts.push(currentImagePart);
  if (currentParts.length > 0) pushTurn('user', currentParts);

  while (contents.length > 0 && contents[0].role !== 'user') {
    contents.shift();
  }
  return contents;
}

export function extractAnbyReply(rawText) {
  const parsed = safeJson(rawText);
  if (parsed && typeof parsed === 'object' && typeof parsed.reply === 'string') {
    const mood = ANBY_MOODS.includes(parsed.mood) ? parsed.mood : 'blase';
    return {
      reply: parsed.reply.trim() || '...',
      mood,
      affinityDelta: toInt(parsed.affinity_delta, 0),
      memoryNote: typeof parsed.memory_note === 'string' && parsed.memory_note.trim() ? parsed.memory_note.trim() : null,
    };
  }
  const clean = String(rawText || '...').trim();
  return {
    reply: clean || '...',
    mood: 'blase',
    affinityDelta: 0,
    memoryNote: null,
  };
}

export function createMessageHandler({
  config,
  memory,
  chatRotator,
  learnRotator,
  gemini,
  learner,
  lowerTower,
  stickerLibrary,
  botTracker = createBotOutgoingTracker(memory),
  startedAt,
}) {
  const chatLocks = new Map();
  const lastMoodByChat = new Map();

  const withChatLock = (chatId, task) => {
    const prev = chatLocks.get(chatId) || Promise.resolve();
    const next = prev.then(task, task).finally(() => {
      if (chatLocks.get(chatId) === next) chatLocks.delete(chatId);
    });
    chatLocks.set(chatId, next);
    return next;
  };

  async function sendTracked(sock, chatId, payload, options = undefined) {
    const msg = await sock.sendMessage(chatId, payload, options);
    botTracker.record(msg, chatId, payload?.text || '');
    return msg;
  }

  async function sendMoodSticker(sock, chatId, mood) {
    if (!config.stickerEveryMessage && !config.autoStickers) return;
    try {
      const picked = await stickerLibrary?.pickStickerBuffer(mood || 'blase');
      if (picked?.buffer) {
        await sendTracked(sock, chatId, { sticker: picked.buffer });
      }
    } catch (err) {
      log.warn(`Envoi sticker ignoré (${mood}): ${err.message}`);
    }
  }

  return async function onMessage(sock, baileysMsg) {
    try {
      if (!baileysMsg?.message) return;
      const chatId = baileysMsg.key?.remoteJid;
      if (!chatId || chatId === 'status@broadcast' || chatId.endsWith('@newsletter')) return;

      const parsed = parseIncomingMessage(baileysMsg);
      if (!parsed) return;

      const isFromMe = Boolean(baileysMsg.key?.fromMe);
      if (isFromMe && botTracker.isEcho(baileysMsg, parsed)) return;

      const botIds = getBotIdentifiers(sock.user);
      const botPhone = extractNumber(sock.user?.id || '');
      const isHostOwner = Boolean(botPhone && config.owners.includes(botPhone));
      const senderId = isFromMe ? (sock.user?.id || getSenderJid(baileysMsg)) : getSenderJid(baileysMsg);
      const senderName = (baileysMsg.pushName || (isFromMe ? 'Boss' : 'Membre')).trim().slice(0, 60);
      const isGroup = isGroupJid(chatId);

      const trigger = evaluateTrigger({
        remoteJid: chatId,
        parsed,
        botIds,
        prefix: config.prefix,
        triggerNames: config.triggerNames,
        allowDm: config.allowDm,
        isFromMe,
        respondToSelf: config.respondToSelf,
        isBotMessageId: (id) => botTracker.hasMessageId(id),
        isHostOwner,
      });

      if (!parsed.text && !parsed.media.hasImage && !parsed.media.hasDocument && !trigger.shouldRespond) return;

      // Écoute passive pour apprentissage linguistique / social en arrière-plan
      if (!trigger.shouldRespond) {
        if (isGroup && config.passiveListen && parsed.text) {
          memory.saveMessage({
            chatId,
            senderId,
            senderName,
            role: 'user',
            content: parsed.text,
          });
          learner.maybeSchedule(chatId);
        }
        return;
      }

      await withChatLock(chatId, async () => {
        let groupMeta = null;
        if (isGroup) {
          try {
            groupMeta = await sock.groupMetadata(chatId);
          } catch (err) {
            log.warn(`Métadonnées groupe ${chatId} indisponibles: ${err.message}`);
          }
        }

        // Si le message vient du propre numéro connecté (fromMe), l'expéditeur est le numéro du bot/propriétaire
        const senderPhone = isFromMe
          ? (botPhone || config.motherNumber)
          : await resolveSenderPhone(sock, baileysMsg, groupMeta);
        const resolvedSenderJid = senderPhone ? `${senderPhone}@s.whatsapp.net` : senderId;

        const perms = isGroup
          ? evaluateGroupPermissions(groupMeta, resolvedSenderJid, sock.user, config.owners, config.motherNumber)
          : {
              isMother: Boolean(
                (config.motherNumber && senderPhone === config.motherNumber) ||
                (isFromMe && !config.motherNumber)
              ),
              isOwner: Boolean(isFromMe || (senderPhone && config.owners.includes(senderPhone))),
              senderIsAdmin: Boolean(isFromMe || (senderPhone && config.owners.includes(senderPhone))),
              botIsAdmin: false,
              participants: [],
            };

        if (isFromMe) {
          perms.isOwner = true;
          if (!config.motherNumber || senderPhone === config.motherNumber) perms.isMother = true;
          if (!isGroup) perms.senderIsAdmin = true;
        }

        if (trigger.isCommand) {
          const handled = await handleCommand({
            sock,
            baileysMsg,
            chatId,
            senderId: resolvedSenderJid,
            senderPhone,
            senderName,
            parsed,
            perms,
            isGroup,
            groupMeta,
            botIds,
            botTracker,
            config,
            memory,
            chatRotator,
            learnRotator,
            gemini,
            lowerTower,
            stickerLibrary,
            startedAt,
          });
          if (handled) return;
        }

        await sock.sendPresenceUpdate('composing', chatId).catch(() => {});

        const cleanText = stripBotMention(parsed.text, botIds);
        const quotePrefix = parsed.quotedText
          ? `(En réponse à : "${parsed.quotedText.slice(0, 220)}") `
          : '';

        const recentMessages = memory.getRecentMessages(chatId, config.contextMessageLimit);

        // Multimodal image
        let currentMediaPart = null;
        let profileImageBuffer = null;
        if (parsed.media.hasImage || (parsed.media.quotedHasImage && !cleanText.startsWith(config.prefix))) {
          try {
            const imgMsg = parsed.media.hasImage
              ? baileysMsg
              : {
                  key: {
                    remoteJid: chatId,
                    id: parsed.contextInfo.stanzaId,
                    participant: parsed.contextInfo.participant,
                  },
                  message: parsed.quotedMessage,
                };
            const imgBuffer = await downloadMediaMessage(imgMsg, 'buffer', {});
            profileImageBuffer = imgBuffer;
            const mime =
              (parsed.media.hasImage
                ? parsed.rawContent.imageMessage?.mimetype
                : parsed.quotedMessage?.imageMessage?.mimetype) || 'image/jpeg';
            currentMediaPart = {
              inlineData: { mimeType: mime, data: imgBuffer.toString('base64') },
            };
          } catch (err) {
            log.debug(`Téléchargement image ignoré: ${err.message}`);
          }
        }

        // Support bureautique : documents texte & PDF
        let docContextNote = '';
        if (!currentMediaPart && (parsed.media.hasDocument || parsed.media.quotedHasDocument)) {
          try {
            const docMsgObj = parsed.media.hasDocument
              ? parsed.rawContent.documentMessage
              : parsed.quotedMessage?.documentMessage;
            const docInfo = classifyIncomingDocument(docMsgObj);
            if (docInfo.kind === 'text' || docInfo.kind === 'pdf') {
              const dlMsg = parsed.media.hasDocument
                ? baileysMsg
                : {
                    key: {
                      remoteJid: chatId,
                      id: parsed.contextInfo.stanzaId,
                      participant: parsed.contextInfo.participant,
                    },
                    message: parsed.quotedMessage,
                  };
              const docBuffer = await downloadMediaMessage(dlMsg, 'buffer', {});
              if (docInfo.kind === 'text') {
                const { text: docText, truncated } = extractUtf8Text(docBuffer, config.maxDocTextBytes);
                docContextNote = `\n\n[Document joint: ${docInfo.fileName}${truncated ? ' (tronqué)' : ''}]\n${docText}`;
              } else if (docInfo.kind === 'pdf') {
                if (docBuffer.length <= config.maxPdfBytes) {
                  currentMediaPart = {
                    inlineData: { mimeType: 'application/pdf', data: docBuffer.toString('base64') },
                  };
                  docContextNote = `\n\n[PDF joint: ${docInfo.fileName}]`;
                } else {
                  docContextNote = `\n\n[PDF joint "${docInfo.fileName}" trop volumineux (> ${Math.round(config.maxPdfBytes / 1024 / 1024)} Mo)]`;
                }
              }
            } else if (docMsgObj?.fileName) {
              docContextNote = `\n\n[Document non pris en charge nativement: ${docMsgObj.fileName}]`;
            }
          } catch (err) {
            log.debug(`Téléchargement document ignoré: ${err.message}`);
          }
        }

        const userPrompt = `${quotePrefix}[${senderName}] ${cleanText || "(t'a mentionnée)"}${docContextNote}`.trim();

        if (cleanText || parsed.media.hasImage || parsed.media.hasDocument) {
          memory.saveMessage({
            chatId,
            senderId: resolvedSenderJid,
            senderName,
            role: 'user',
            content: cleanText || (parsed.media.hasDocument ? '[Document envoyé]' : '[Image envoyée]'),
          });
        }

        const roleLabel = perms.isMother
          ? 'ta mère (Maman/Boss)'
          : perms.isOwner
            ? 'second owner'
            : perms.senderIsAdmin
              ? 'admin du groupe'
              : 'membre';

        const relation = memory.getUserRelation(senderPhone || resolvedSenderJid);
        const stickerMoods = stickerLibrary.getAvailableMoods();
        const pendingTasks = memory.listTasks(chatId, { status: 'pending', limit: 10 });

        const systemInstruction = buildAnbySystemPrompt({
          motherNumber: config.motherNumber,
          senderName,
          senderPhone: senderPhone || resolvedSenderJid,
          role: roleLabel,
          isGroup,
          groupMeta: groupMeta
            ? { subject: groupMeta.subject, participants: groupMeta.participants, desc: groupMeta.desc }
            : null,
          botIsAdmin: perms.botIsAdmin,
          affinity: relation.affinity,
          notes: relation.notes,
          lastMood: lastMoodByChat.get(chatId) || null,
          chatSummary: memory.getChatSummaryRow(chatId)?.summary || '',
          groupContext: memory.getGroupContext(chatId),
          userProfiles: memory.getUserProfiles(chatId, 10),
          glossary: memory.getGlossary(chatId, 25),
          pendingTasks,
          availableMoods: stickerMoods.length ? stickerMoods : ANBY_MOODS,
          timezone: config.timezone,
        });

        const quotedKey = parsed.contextInfo?.stanzaId
          ? {
              remoteJid: chatId,
              id: parsed.contextInfo.stanzaId,
              participant: parsed.contextInfo.participant,
              fromMe: Boolean(
                botTracker.hasMessageId(parsed.contextInfo.stanzaId) ||
                (parsed.contextInfo.participant && isBotId(parsed.contextInfo.participant, botIds))
              ),
            }
          : null;

        const tools = buildToolDeclarations({
          isGroup,
          hasImageForProfile: isGroup && Boolean(profileImageBuffer),
          hasLowerTower: Boolean(lowerTower?.isConfigured),
        });

        const toolHandler = createToolHandler({
          sock,
          chatId,
          isGroup,
          senderId: resolvedSenderJid,
          senderPhone,
          senderName,
          mentionedJids: parsed.mentionedJids,
          quotedSender: parsed.quotedParticipant,
          quotedKey,
          perms,
          groupMeta,
          botUser: sock.user,
          memory,
          lowerTower,
          ownerNumbers: config.owners,
          profileImageBuffer,
          timezone: config.timezone,
        });

        const contents = buildGeminiContents(recentMessages, userPrompt, currentMediaPart);
        const { text, sideEffects } = await gemini.generateWithTools({
          systemInstruction,
          contents,
          tools,
          toolHandler,
          maxOutputTokens: 1400,
        });

        const out = extractAnbyReply(text);
        let replyText = out.reply;
        let mood = out.mood;

        const mentionsToAttach = [];
        const extraTexts = [];
        const docsToSend = [];
        for (const fx of sideEffects) {
          if (fx.type === 'direct_message') {
            const formattedDirect = config.alwaysBold ? formatWhatsAppBold(fx.text) : fx.text;
            await sendTracked(sock, chatId, { text: formattedDirect, mentions: fx.mentions || [] }, { quoted: baileysMsg });
          } else if (fx.type === 'mentions' && Array.isArray(fx.jids)) {
            mentionsToAttach.push(...fx.jids);
          } else if (fx.type === 'extra_text' && fx.text) {
            extraTexts.push(fx.text);
          } else if (fx.type === 'document' && fx.document) {
            docsToSend.push(fx);
          }
        }

        if (replyText.includes(REFUSAL_NOT_ADMIN)) mood = 'blase';
        if (replyText.includes(REFUSAL_NO_MANA)) mood = 'irritee';

        await sleep(Math.min(1800, 300 + replyText.length * 18));

        if (replyText) {
          const boldText = config.alwaysBold ? formatWhatsAppBold(replyText) : replyText;
          await sendTracked(
            sock,
            chatId,
            {
              text: boldText,
              ...(mentionsToAttach.length ? { mentions: [...new Set(mentionsToAttach)] } : {}),
            },
            { quoted: baileysMsg }
          );
          memory.saveMessage({
            chatId,
            senderId: 'anby-bot',
            senderName: config.botName,
            role: 'model',
            content: replyText,
          });
        }

        for (const extra of extraTexts) {
          await sleep(650);
          const boldExtra = config.alwaysBold ? formatWhatsAppBold(extra) : extra;
          await sendTracked(sock, chatId, { text: boldExtra });
        }

        for (const docFx of docsToSend.slice(0, 2)) {
          const cap = docFx.caption && config.alwaysBold ? formatWhatsAppBold(docFx.caption) : (docFx.caption || '');
          await sendTracked(
            sock,
            chatId,
            {
              document: docFx.document.buffer,
              fileName: docFx.document.fileName,
              mimetype: docFx.document.mimetype,
              caption: cap,
            },
            { quoted: baileysMsg }
          );
        }

        // Sticker d'humeur envoyé APRÈS chaque message d'Anby (description « Anby Lycoris • C-2 »)
        await sendMoodSticker(sock, chatId, mood);
        await sock.sendPresenceUpdate('paused', chatId).catch(() => {});
        lastMoodByChat.set(chatId, mood);

        memory.updateUserRelation(senderPhone || resolvedSenderJid, {
          displayName: senderName,
          affinityDelta: out.affinityDelta,
          memoryNote: out.memoryNote,
        });

        learner.maybeSchedule(chatId);
      });
    } catch (err) {
      log.error(`Erreur traitement message: ${err.message}`);
      try {
        const chatId = baileysMsg?.key?.remoteJid;
        if (chatId) {
          const fallbackMsg =
            err.code === 'ALL_KEYS_EXHAUSTED'
              ? `Eh bah... j'ai plus de réseau là, réessaie dans ${err.retryAfterSec}s`
              : "Eh bah... j'ai la tête ailleurs là, reviens plus tard";
          const formattedFallback = config.alwaysBold ? formatWhatsAppBold(fallbackMsg) : fallbackMsg;
          await sendTracked(sock, chatId, { text: formattedFallback }, { quoted: baileysMsg });
          await sendMoodSticker(sock, chatId, 'fatiguee');
        }
      } catch {
        // silence
      }
    }
  };
}
