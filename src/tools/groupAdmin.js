import {
  extractNumber,
  formatMentionTag,
  getBotIdentifiers,
  isBotId,
  isGroupJid,
  isSameUser,
  normalizeJid,
  normalizePhone,
  phoneToJid,
} from '../utils/jid.js';
import { REFUSAL_NO_MANA, REFUSAL_NOT_ADMIN } from '../persona/anby.js';

export function evaluateGroupPermissions(groupMeta, senderJid, botUser, ownerNumbers = [], motherNumber = '') {
  const senderNum = extractNumber(senderJid);
  const allOwners = new Set([...(ownerNumbers || []), motherNumber].filter(Boolean));
  const isMother = Boolean(motherNumber && senderNum === motherNumber);
  const isOwner = Boolean(senderNum && allOwners.has(senderNum));
  const botIds = getBotIdentifiers(botUser);

  const participants = groupMeta?.participants || [];
  let senderParticipant = null;
  let botParticipant = null;

  for (const p of participants) {
    const pid = normalizeJid(p.id || '');
    const plid = normalizeJid(p.lid || '');
    const pPhone = normalizeJid(p.phoneNumber || p.jid || '');

    if (
      !senderParticipant &&
      (isSameUser(senderJid, pid) ||
        (plid && isSameUser(senderJid, plid)) ||
        (pPhone && isSameUser(senderJid, pPhone)))
    ) {
      senderParticipant = p;
    }
    if (
      !botParticipant &&
      (isBotId(pid, botIds) || (plid && isBotId(plid, botIds)) || (pPhone && isBotId(pPhone, botIds)))
    ) {
      botParticipant = p;
    }
  }

  const senderIsAdmin = Boolean(
    isOwner || senderParticipant?.admin === 'admin' || senderParticipant?.admin === 'superadmin'
  );
  const botIsAdmin = Boolean(botParticipant?.admin === 'admin' || botParticipant?.admin === 'superadmin');

  return {
    isMother,
    isOwner,
    senderIsAdmin,
    botIsAdmin,
    senderParticipant,
    botParticipant,
    participants,
  };
}

function guardAdminAction(chatId, perms, { requireBotAdmin = true } = {}) {
  if (!isGroupJid(chatId)) {
    return { ok: false, code: 'not_group', error: 'Ça ne marche que dans un groupe.' };
  }
  if (!perms.senderIsAdmin) {
    return { ok: false, code: 'forbidden', error: REFUSAL_NO_MANA };
  }
  if (requireBotAdmin && !perms.botIsAdmin) {
    return { ok: false, code: 'bot_not_admin', error: REFUSAL_NOT_ADMIN };
  }
  return { ok: true };
}

export function resolveTargetJids({ mentionedJids = [], rawArgs = [], quotedSender = null } = {}) {
  const targets = new Set();
  for (const m of mentionedJids) {
    const n = normalizeJid(m);
    if (n) targets.add(n);
  }
  for (const arg of rawArgs) {
    const cleanDigits = String(arg || '').replace(/\D/g, '');
    if (cleanDigits.length >= 8 && cleanDigits.length <= 15) {
      const normalized = normalizePhone(arg);
      const jid = phoneToJid(normalized || cleanDigits);
      if (jid) targets.add(jid);
    }
  }
  if (targets.size === 0 && quotedSender) {
    targets.add(normalizeJid(quotedSender));
  }
  return [...targets];
}

/**
 * Associe les JID/numéros cibles aux vrais `p.id` du groupe (compatibilité @lid / @s.whatsapp.net).
 */
export function mapTargetsToParticipantIds(targets, participants = []) {
  const resolved = new Set();
  for (const t of targets || []) {
    const tNorm = normalizeJid(t);
    const tNum = extractNumber(tNorm);
    const found = participants.find((p) => {
      const ids = [p.id, p.phoneNumber, p.lid].filter(Boolean);
      return ids.some((v) => normalizeJid(v) === tNorm || (tNum && extractNumber(v) === tNum));
    });
    if (found?.id) {
      resolved.add(normalizeJid(found.id));
    } else if (tNorm) {
      resolved.add(tNorm);
    }
  }
  return [...resolved];
}

export const groupActions = {
  async addMembers({ sock, chatId, perms, targets }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    if (!targets || targets.length === 0) {
      return { ok: false, error: 'Aucun numéro valide. Exemple : !add 2376XXXXXXXX' };
    }

    const res = await sock.groupParticipantsUpdate(chatId, targets, 'add');
    const summary = (res || []).map((r) => {
      const code = String(r.status);
      if (code === '200') return `${formatMentionTag(r.jid)} : ajouté`;
      if (code === '403') return `${formatMentionTag(r.jid)} : bloqué par ses réglages (invitation requise)`;
      if (code === '409') return `${formatMentionTag(r.jid)} : déjà dans le groupe`;
      if (code === '408') return `${formatMentionTag(r.jid)} : a quitté récemment`;
      return `${formatMentionTag(r.jid)} : échec (code ${code})`;
    });
    return {
      ok: true,
      action: 'add',
      details: summary,
      mentions: targets,
      message: summary.join('\n'),
    };
  },

  async removeMembers({ sock, chatId, perms, targets, botUser, ownerNumbers = [] }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    const botIds = getBotIdentifiers(botUser);
    const protectedOwners = new Set((ownerNumbers || []).filter(Boolean));
    const mapped = mapTargetsToParticipantIds(targets, perms.participants);
    const filtered = mapped.filter((t) => {
      if (isBotId(t, botIds)) return false;
      const p = perms.participants?.find((x) => normalizeJid(x.id) === t);
      const nums = [extractNumber(t), extractNumber(p?.phoneNumber), extractNumber(p?.id)].filter(Boolean);
      return !nums.some((n) => protectedOwners.has(n));
    });
    if (filtered.length === 0) {
      return { ok: false, error: 'Personne à retirer (introuvable ou protégé).' };
    }

    await sock.groupParticipantsUpdate(chatId, filtered, 'remove');
    return {
      ok: true,
      action: 'remove',
      mentions: filtered,
      message: `${filtered.map(formatMentionTag).join(', ')} a été retiré du groupe.`,
    };
  },

  async promoteMembers({ sock, chatId, perms, targets }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    const mapped = mapTargetsToParticipantIds(targets, perms.participants);
    if (mapped.length === 0) {
      return { ok: false, error: 'Mentionne ou cite qui promouvoir.' };
    }
    await sock.groupParticipantsUpdate(chatId, mapped, 'promote');
    return {
      ok: true,
      action: 'promote',
      mentions: mapped,
      message: `${mapped.map(formatMentionTag).join(', ')} passe admin.`,
    };
  },

  async demoteMembers({ sock, chatId, perms, targets }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    const mapped = mapTargetsToParticipantIds(targets, perms.participants);
    if (mapped.length === 0) {
      return { ok: false, error: 'Mentionne ou cite qui rétrograder.' };
    }
    await sock.groupParticipantsUpdate(chatId, mapped, 'demote');
    return {
      ok: true,
      action: 'demote',
      mentions: mapped,
      message: `${mapped.map(formatMentionTag).join(', ')} n'est plus admin.`,
    };
  },

  async closeGroup({ sock, chatId, perms }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    await sock.groupSettingUpdate(chatId, 'announcement');
    return { ok: true, action: 'close', message: 'Groupe fermé (admins seulement).' };
  },

  async openGroup({ sock, chatId, perms }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    await sock.groupSettingUpdate(chatId, 'not_announcement');
    return { ok: true, action: 'open', message: 'Groupe rouvert à tout le monde.' };
  },

  async setGroupSubject({ sock, chatId, perms, subject }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    const name = String(subject || '').trim().slice(0, 100);
    if (!name) return { ok: false, error: 'Donne le nouveau nom du groupe.' };
    await sock.groupUpdateSubject(chatId, name);
    return { ok: true, action: 'setname', message: `Nom du groupe changé : ${name}` };
  },

  async setGroupDescription({ sock, chatId, perms, description }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    await sock.groupUpdateDescription(chatId, String(description || '').trim());
    return { ok: true, action: 'setdesc', message: 'Description du groupe mise à jour.' };
  },

  async setGroupPicture({ sock, chatId, perms, imageBuffer }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    if (!imageBuffer || imageBuffer.length === 0) {
      return { ok: false, error: 'Envoie ou cite une image avec ta demande pour changer la photo du groupe.' };
    }
    await sock.updateProfilePicture(chatId, imageBuffer);
    return { ok: true, action: 'setpp', message: 'Photo du groupe mise à jour.' };
  },

  async setGroupLock({ sock, chatId, perms, locked }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    await sock.groupSettingUpdate(chatId, locked ? 'locked' : 'unlocked');
    return {
      ok: true,
      action: locked ? 'locked' : 'unlocked',
      message: locked ? 'Infos du groupe verrouillées.' : 'Infos du groupe déverrouillées.',
    };
  },

  async deleteMessage({ sock, chatId, perms, quotedKey }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: true });
    if (!check.ok) return check;
    if (!quotedKey) return { ok: false, error: 'Réponds au message à supprimer.' };
    await sock.sendMessage(chatId, { delete: quotedKey });
    return { ok: true, action: 'delete_message', message: 'Message supprimé.' };
  },

  async createGroup({ sock, perms, name, numbers = [], mentionedJids = [] }) {
    if (!perms.isMother && !perms.isOwner) return { ok: false, code: 'forbidden', error: REFUSAL_NO_MANA };
    const jids = resolveTargetJids({ mentionedJids, rawArgs: numbers });
    const meta = await sock.groupCreate(name || 'Nouveau groupe', jids);
    return {
      ok: true,
      action: 'group_create',
      groupId: meta.id,
      subject: meta.subject,
      message: `Groupe "${meta.subject}" créé.`,
    };
  },

  async joinGroup({ sock, perms, link }) {
    if (!perms.isMother && !perms.isOwner) return { ok: false, code: 'forbidden', error: REFUSAL_NO_MANA };
    const m = String(link || '').match(/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]+)/i);
    if (!m) return { ok: false, error: 'Lien d’invitation WhatsApp invalide.' };
    const groupId = await sock.groupAcceptInvite(m[1]);
    return { ok: true, action: 'group_join', groupId: groupId || null, message: 'Groupe rejoint.' };
  },

  async leaveGroup({ sock, chatId, perms }) {
    if (!perms.isMother && !perms.isOwner) return { ok: false, code: 'forbidden', error: REFUSAL_NO_MANA };
    if (!isGroupJid(chatId)) return { ok: false, error: 'Pas dans un groupe.' };
    await sock.groupLeave(chatId);
    return { ok: true, action: 'group_leave', message: 'Groupe quitté.' };
  },

  async tagAll({ chatId, perms, participants, note = '', hidden = false }) {
    const check = guardAdminAction(chatId, perms, { requireBotAdmin: false });
    if (!check.ok) return check;
    const mentions = (participants || []).map((p) => normalizeJid(p.id)).filter(Boolean);
    if (mentions.length === 0) return { ok: false, error: 'Aucun membre trouvé.' };

    if (hidden) {
      const text = note?.trim() || 'Annonce générale.';
      return { ok: true, action: 'hidetag', mentions, message: text };
    }

    const header = note?.trim() ? `${note.trim()}\n\n` : '';
    const list = mentions.map((j) => formatMentionTag(j)).join(' ');
    return { ok: true, action: 'tagall', mentions, message: `${header}${list}` };
  },

  formatGroupInfo(groupMeta) {
    if (!groupMeta) return { ok: false, error: 'Métadonnées du groupe indisponibles.' };
    const participants = groupMeta.participants || [];
    const admins = participants.filter((p) => p.admin === 'admin' || p.admin === 'superadmin');
    const isClosed = groupMeta.announce ? 'Fermé (admins uniquement)' : 'Ouvert à tous';
    const lines = [
      `Groupe : ${groupMeta.subject || 'Inconnu'}`,
      `Membres : ${participants.length} (${admins.length} admins)`,
      `Statut : ${isClosed}`,
    ];
    if (groupMeta.desc) lines.push(`Description : ${groupMeta.desc.slice(0, 300)}`);
    return { ok: true, message: lines.join('\n') };
  },
};
