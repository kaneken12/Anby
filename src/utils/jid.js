/**
 * Utilitaires pour normaliser les identifiants WhatsApp (JID / LID / numéros)
 * et les numéros de téléphone au format LOWER TOWER.
 */

export const DEFAULT_COUNTRY_CODE = '237';
export const PHONE_EMAIL_DOMAIN = 'phone.lowertower.app';

export function normalizeJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const [left, server] = jid.split('@');
  if (!server) return jid.trim();
  const cleanLeft = left.split(':')[0].trim();
  return `${cleanLeft}@${server.trim()}`;
}

export function extractNumber(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const normalized = normalizeJid(jid);
  return normalized.split('@')[0].replace(/\D/g, '');
}

export function phoneToJid(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `${digits}@s.whatsapp.net`;
}

export function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

export function isSameUser(jidA, jidB) {
  if (!jidA || !jidB) return false;
  const a = normalizeJid(jidA);
  const b = normalizeJid(jidB);
  if (a === b) return true;
  const numA = extractNumber(a);
  const numB = extractNumber(b);
  return Boolean(numA && numB && numA === numB && a.split('@')[1] === b.split('@')[1]);
}

export function getBotIdentifiers(sockUser) {
  const ids = new Set();
  if (!sockUser) return ids;
  if (sockUser.id) ids.add(normalizeJid(sockUser.id));
  if (sockUser.lid) ids.add(normalizeJid(sockUser.lid));
  return ids;
}

export function isBotId(targetJid, botIds) {
  if (!targetJid || !botIds) return false;
  const normalized = normalizeJid(targetJid);
  if (botIds.has(normalized)) return true;
  for (const bid of botIds) {
    if (isSameUser(normalized, bid)) return true;
  }
  return false;
}

export function getSenderJid(msg) {
  if (!msg?.key) return '';
  const remote = msg.key.remoteJid || '';
  if (isGroupJid(remote)) {
    return normalizeJid(msg.key.participantPn || msg.key.participantAlt || msg.key.participant || msg.participant || '');
  }
  return normalizeJid(msg.key.remoteJidAlt || remote);
}

/**
 * Résout le numéro réel (chiffres uniquement) d'un expéditeur Baileys,
 * y compris lorsque WhatsApp fournit un @lid au lieu du @s.whatsapp.net.
 */
export async function resolveSenderPhone(sock, msg, groupMeta = null) {
  const k = msg?.key || {};
  const candidates = [k.participantPn, k.participantAlt, k.remoteJidAlt, k.participant, msg?.participant, k.remoteJid];
  const pn = candidates.find((j) => j && String(j).endsWith('@s.whatsapp.net'));
  if (pn) return extractNumber(pn);

  const lid = candidates.find((j) => j && String(j).endsWith('@lid'));
  if (lid) {
    const normLid = normalizeJid(lid);
    if (groupMeta?.participants) {
      const p = groupMeta.participants.find(
        (x) => normalizeJid(x.lid || '') === normLid || normalizeJid(x.id || '') === normLid
      );
      const pPn = p?.phoneNumber || (p?.id?.endsWith('@s.whatsapp.net') ? p.id : null);
      if (pPn) return extractNumber(pPn);
    }
    try {
      const mapped = await sock?.signalRepository?.lidMapping?.getPNForLID?.(lid);
      if (mapped) return extractNumber(mapped);
    } catch {
      // ignore
    }
    return extractNumber(lid);
  }
  return extractNumber(getSenderJid(msg));
}

/**
 * Résout un JID cible (potentiellement @lid) vers un numéro de téléphone réel.
 */
export async function resolveJidToPhone(sock, jid, groupMeta = null) {
  if (!jid) return '';
  const norm = normalizeJid(jid);
  if (norm.endsWith('@s.whatsapp.net')) return extractNumber(norm);
  if (norm.endsWith('@lid')) {
    if (groupMeta?.participants) {
      const p = groupMeta.participants.find(
        (x) => normalizeJid(x.lid || '') === norm || normalizeJid(x.id || '') === norm
      );
      const pPn = p?.phoneNumber || (p?.id?.endsWith('@s.whatsapp.net') ? p.id : null);
      if (pPn) return extractNumber(pPn);
    }
    try {
      const mapped = await sock?.signalRepository?.lidMapping?.getPNForLID?.(norm);
      if (mapped) return extractNumber(mapped);
    } catch {
      // ignore
    }
  }
  return extractNumber(norm);
}

/**
 * Normalise un numéro en format international (chiffres uniquement), identique à lower-tower-site.
 */
export function normalizePhone(raw, countryCode = DEFAULT_COUNTRY_CODE) {
  const trimmed = String(raw || '').trim();
  const cc = String(countryCode || '').replace(/\D/g, '');
  let num = trimmed.replace(/\D/g, '');
  if (!num) return null;

  if (trimmed.startsWith('+')) {
    // déjà international
  } else if (num.startsWith('00')) {
    num = num.slice(2);
  } else if (cc && num.startsWith(cc) && num.length > cc.length + 7) {
    // l'utilisateur a déjà tapé l'indicatif (ex: 237692798136 -> 12 chiffres)
  } else {
    num = cc + num.replace(/^0+/, '');
  }

  return /^[0-9]{8,15}$/.test(num) ? num : null;
}

export function phoneToAuthEmail(normalized) {
  return `${normalized}@${PHONE_EMAIL_DOMAIN}`;
}

export function formatMentionTag(jid) {
  const user = extractNumber(jid) || normalizeJid(jid).split('@')[0];
  return `@${user}`;
}
