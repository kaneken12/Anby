import { isBotId, isGroupJid, normalizeJid } from '../utils/jid.js';

export function unwrapMessage(rawMessage) {
  let msg = rawMessage;
  let guard = 0;
  while (msg && guard < 5) {
    guard += 1;
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
    } else if (msg.viewOnceMessage?.message) {
      msg = msg.viewOnceMessage.message;
    } else if (msg.viewOnceMessageV2?.message) {
      msg = msg.viewOnceMessageV2.message;
    } else if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return msg || null;
}

export function parseIncomingMessage(baileysMsg) {
  const message = unwrapMessage(baileysMsg?.message);
  if (!message) return null;

  const text =
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    '';

  const contextInfo =
    message.extendedTextMessage?.contextInfo ||
    message.imageMessage?.contextInfo ||
    message.videoMessage?.contextInfo ||
    message.documentMessage?.contextInfo ||
    message.stickerMessage?.contextInfo ||
    message.audioMessage?.contextInfo ||
    {};

  const mentionedJids = (contextInfo.mentionedJid || []).map(normalizeJid).filter(Boolean);
  const quotedParticipant = contextInfo.participant ? normalizeJid(contextInfo.participant) : null;
  const quotedMessage = unwrapMessage(contextInfo.quotedMessage);
  const quotedText =
    quotedMessage?.conversation ||
    quotedMessage?.extendedTextMessage?.text ||
    quotedMessage?.imageMessage?.caption ||
    quotedMessage?.videoMessage?.caption ||
    quotedMessage?.documentMessage?.caption ||
    quotedMessage?.documentMessage?.fileName ||
    '';

  const hasImage = Boolean(message.imageMessage);
  const hasVideo = Boolean(message.videoMessage);
  const isGif = Boolean(message.videoMessage?.gifPlayback);
  const hasSticker = Boolean(message.stickerMessage);
  const hasDocument = Boolean(message.documentMessage);

  return {
    text: String(text || '').trim(),
    contextInfo,
    mentionedJids,
    quotedParticipant,
    quotedMessage,
    quotedText: String(quotedText || '').trim(),
    media: {
      hasImage,
      hasVideo,
      isGif,
      hasSticker,
      hasDocument,
      quotedHasImage: Boolean(quotedMessage?.imageMessage),
      quotedHasVideo: Boolean(quotedMessage?.videoMessage),
      quotedIsGif: Boolean(quotedMessage?.videoMessage?.gifPlayback),
      quotedHasSticker: Boolean(quotedMessage?.stickerMessage),
      quotedHasDocument: Boolean(quotedMessage?.documentMessage),
    },
    rawContent: message,
  };
}

export function evaluateTrigger({
  remoteJid,
  parsed,
  botIds,
  prefix = '!',
  triggerNames = ['anby'],
  allowDm = true,
  isFromMe = false,
  respondToSelf = true,
  isBotMessageId = null,
  isHostOwner = false,
}) {
  const isGroup = isGroupJid(remoteJid);
  const text = parsed?.text || '';

  const isCommand = text.startsWith(prefix) && text.length > prefix.length && !text.startsWith(`${prefix} `);
  const isMentioned = (parsed.mentionedJids || []).some((m) => isBotId(m, botIds));

  const stanzaId = parsed.contextInfo?.stanzaId || '';
  const quotedIsKnownBotMsg = Boolean(stanzaId && isBotMessageId && isBotMessageId(stanzaId));
  const isReplyingToBot = isHostOwner
    ? quotedIsKnownBotMsg
    : Boolean(quotedIsKnownBotMsg || (parsed.quotedParticipant && isBotId(parsed.quotedParticipant, botIds)));

  const lower = text.toLowerCase();
  const namedInText = triggerNames.some((name) => {
    if (!name) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(^|[\\s@.,!?;:"'()\\-])${escaped}($|[\\s.,!?;:"'()\\-])`, 'i');
    return regex.test(lower);
  });

  // Messages envoyés depuis le propre numéro sur lequel le bot est connecté
  if (isFromMe) {
    if (!respondToSelf) {
      return { shouldRespond: false, reason: 'from_me_disabled', isCommand, isGroup };
    }
    const isSelfChat = !isGroup && isBotId(remoteJid, botIds);
    if (isCommand) {
      return { shouldRespond: true, reason: 'self_command', isCommand: true, isGroup };
    }
    if (isSelfChat) {
      return { shouldRespond: true, reason: 'self_chat', isCommand: false, isGroup: false };
    }
    if (isMentioned || isReplyingToBot || namedInText) {
      return {
        shouldRespond: true,
        reason: isMentioned ? 'self_mention' : isReplyingToBot ? 'self_reply' : 'self_name_tag',
        isCommand: false,
        isGroup,
      };
    }
    return { shouldRespond: false, reason: 'from_me_not_addressed', isCommand: false, isGroup };
  }

  if (!isGroup) {
    return {
      shouldRespond: isCommand || allowDm,
      reason: isCommand ? 'command' : allowDm ? 'dm' : 'dm_disabled',
      isCommand,
      isGroup: false,
    };
  }

  if (isCommand) {
    return { shouldRespond: true, reason: 'command', isCommand: true, isGroup: true };
  }

  if (isMentioned) {
    return { shouldRespond: true, reason: 'mention', isCommand: false, isGroup: true };
  }

  if (isReplyingToBot) {
    return { shouldRespond: true, reason: 'reply', isCommand: false, isGroup: true };
  }

  if (namedInText) {
    return { shouldRespond: true, reason: 'name_tag', isCommand: false, isGroup: true };
  }

  return { shouldRespond: false, reason: 'none', isCommand: false, isGroup: true };
}

export function stripBotMention(text, botIds) {
  let cleaned = String(text || '');
  for (const id of botIds || []) {
    const num = id.split('@')[0].split(':')[0];
    if (num) {
      cleaned = cleaned.replace(new RegExp(`@${num}\\b`, 'g'), '').trim();
    }
  }
  return cleaned.replace(/\s{2,}/g, ' ').trim();
}
