import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { computeDerivative, evaluateMath } from '../tools/math.js';
import { groupActions, resolveTargetJids } from '../tools/groupAdmin.js';
import { mediaToSticker } from '../tools/stickers.js';
import { buildDocumentAttachment } from '../tools/office.js';
import { formatDueDate, formatTaskList, normalizePriority, parseDueDate } from '../tools/tasks.js';
import { buildAnbySystemPrompt, REFUSAL_NO_MANA } from '../persona/anby.js';
import { fmtAmount, formatBankAccountSheet, normalizeCurrency } from '../lowerTower/client.js';
import { extractNumber, isBotId, resolveJidToPhone } from '../utils/jid.js';
import { formatWhatsAppBold, safeJson } from '../utils/json.js';
import {
  computeDeviceHash,
  deriveShortSessionId,
  exportSessionFromAuthDir,
  isRegisteredCreds,
  readCurrentCredsSync,
} from '../auth/sessionManager.js';

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d}j`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${s % 60}s`);
  return parts.join(' ');
}

async function downloadTargetMedia(baileysMsg, parsed, kind = 'any') {
  const m = parsed.media;
  let targetMsg = null;
  let meta = null;

  if ((kind === 'image' || kind === 'any') && m.hasImage) {
    targetMsg = baileysMsg;
    meta = { isAnimated: false, isWebp: false, ext: 'jpg' };
  } else if ((kind === 'sticker' || kind === 'any') && m.hasSticker) {
    targetMsg = baileysMsg;
    meta = { isAnimated: false, isWebp: true, ext: 'webp' };
  } else if (kind === 'any' && m.hasVideo) {
    targetMsg = baileysMsg;
    meta = { isAnimated: true, isWebp: false, ext: 'mp4' };
  } else if (parsed.quotedMessage) {
    const quotedKey = {
      remoteJid: baileysMsg.key.remoteJid,
      id: parsed.contextInfo.stanzaId,
      participant: parsed.contextInfo.participant,
    };
    const fakeQuoted = { key: quotedKey, message: parsed.quotedMessage };

    if ((kind === 'image' || kind === 'any') && m.quotedHasImage) {
      targetMsg = fakeQuoted;
      meta = { isAnimated: false, isWebp: false, ext: 'jpg' };
    } else if ((kind === 'sticker' || kind === 'any') && m.quotedHasSticker) {
      targetMsg = fakeQuoted;
      meta = { isAnimated: false, isWebp: true, ext: 'webp' };
    } else if (kind === 'any' && m.quotedHasVideo) {
      targetMsg = fakeQuoted;
      meta = { isAnimated: true, isWebp: false, ext: 'mp4' };
    }
  }

  if (!targetMsg) return null;
  const buffer = await downloadMediaMessage(targetMsg, 'buffer', {});
  return { buffer, ...meta };
}

/**
 * Exécute une commande explicite (!help, !bank, !wallet, !depot, !calc, !sticker, !task, !add, etc.).
 */
export async function handleCommand({
  sock,
  baileysMsg,
  chatId,
  senderId,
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
}) {
  const withoutPrefix = parsed.text.slice(config.prefix.length).trim();
  const [rawCmd, ...args] = withoutPrefix.split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();
  const argText = args.join(' ').trim();
  const p = config.prefix;

  const sendRaw = async (payload, options = undefined) => {
    const msg = await sock.sendMessage(chatId, payload, options);
    botTracker?.record(msg, chatId, payload?.text || '');
    return msg;
  };

  const sendMoodSticker = async (mood) => {
    if (!config.stickerEveryMessage && !config.autoStickers) return;
    try {
      const picked = await stickerLibrary?.pickStickerBuffer(mood || 'blase');
      if (picked?.buffer) {
        await sendRaw({ sticker: picked.buffer });
      }
    } catch {
      // Ne jamais bloquer une réponse sur Termux si l'envoi du sticker échoue
    }
  };

  const reply = async (text, mentions = [], mood = 'blase') => {
    const finalText = config.alwaysBold ? formatWhatsAppBold(text) : text;
    await sendRaw({ text: finalText, ...(mentions.length ? { mentions } : {}) }, { quoted: baileysMsg });
    await sendMoodSticker(mood);
  };

  switch (cmd) {
    case 'help':
    case 'menu':
    case 'aide': {
      await reply(
        [
          `${config.botName} — commandes rapides (ou parle-moi normalement)`,
          ``,
          `Lower Tower (synchro site en direct)`,
          `• ${p}wallet [pseudo/num] / ${p}solde — Fiche Wallet`,
          `• ${p}bank [player|union] — Classement Bank of Ganimede`,
          `• ${p}depot <cible> <montant> <AC|GEM> — Envoyer des fonds`,
          `• ${p}credit <cible> <montant> <AC|GEM> [| motif] (owner)`,
          `• ${p}debit <cible> <montant> <AC|GEM> [| motif] (owner)`,
          `• ${p}historique [pseudo/num] — Derniers mouvements`,
          `• ${p}fiche [pseudo/num] — Fiche officielle du site`,
          `• ${p}prets — Prêts / Ask Loan`,
          `• ${p}connexion <mdp> (en DM uniquement) — Lier ton compte du site`,
          ``,
          `Tâches & Rappels`,
          `• ${p}task <titre> [| échéance] [| priorité] • ${p}remind <délai> | <msg>`,
          `• ${p}tasks [all|done|mine] • ${p}done <id> • ${p}deltask <id> • ${p}cleartasks`,
          ``,
          `Bureautique & Maths`,
          `• ${p}office, ${p}mail, ${p}cr, ${p}resume, ${p}corriger, ${p}traduire, ${p}doc`,
          `• ${p}calc <expr> • ${p}deriv <expr>`,
          ``,
          `Stickers & Mémoire`,
          `• ${p}sticker (${p}s) • ${p}savesticker <humeur> • ${p}stickers`,
          `• ${p}memory • ${p}learn <terme> = <sens> • ${p}forget`,
          ``,
          `Groupes & Système`,
          `• ${p}add, ${p}kick, ${p}promote, ${p}demote, ${p}tagall, ${p}hidetag, ${p}close, ${p}open, ${p}setname, ${p}setdesc, ${p}setpp, ${p}del, ${p}lock, ${p}unlock, ${p}groupinfo`,
          `• ${p}creategroup <nom> [nums...] • ${p}join <lien> • ${p}leave`,
          `• ${p}status / ${p}keys — État & rotation des 10 clés Gemini (5 chat + 5 apprentissage)`,
          `• ${p}session [list|backup] (owner) — Obtenir/sauvegarder le SESSION_ID WhatsApp`,
        ].join('\n'),
        [],
        'blase'
      );
      return true;
    }

    // ---- Commandes Lower Tower (Supabase) ----
    case 'connexion':
    case 'login': {
      if (isGroup) {
        await reply(`Eh bah... fais pas ça en groupe, envoie ${p}connexion <mot_de_passe> en privé.`, [], 'irritee');
        return true;
      }
      if (!argText) {
        await reply(`Envoie ${p}connexion <ton_mot_de_passe_du_site> en privé.`, [], 'indifferente');
        return true;
      }
      try {
        const res = await lowerTower.linkPlayerAccount({ whatsappPhone: senderPhone, password: argText });
        await reply(`C'est bon, t'es lié à @${res.pseudo} (${res.displayName}).`, [], 'contente');
      } catch (err) {
        await reply(`Tsiup... ${err.message}`, [], 'irritee');
      }
      return true;
    }

    case 'deconnexion':
    case 'logout_site': {
      const removed = lowerTower.unlinkPlayerAccount(senderPhone);
      await reply(removed ? 'Session du site déliée.' : "T'avais même pas de session liée.", [], 'blase');
      return true;
    }

    case 'wallet':
    case 'solde':
    case 'compte': {
      let target = argText || senderPhone;
      if (parsed.mentionedJids?.length) {
        const resolved = await resolveJidToPhone(sock, parsed.mentionedJids[0], groupMeta);
        if (resolved) target = resolved;
      }
      try {
        const res = await lowerTower.getWalletCard(target);
        if (!res.ok) {
          await reply(`Ahan... ${res.error}`, [], 'indifferente');
          return true;
        }
        await reply(res.formatted, [], 'blase');
      } catch (err) {
        await reply(`Eh bah... erreur Lower Tower : ${err.message}`, [], 'fatiguee');
      }
      return true;
    }

    case 'bank':
    case 'banque': {
      try {
        const filter = (args[0] || 'all').toLowerCase();
        const accounts = await lowerTower.listBankAccounts();
        const filtered =
          filter === 'player' || filter === 'joueurs'
            ? accounts.filter((a) => a.account_type !== 'union')
            : filter === 'union' || filter === 'unions'
              ? accounts.filter((a) => a.account_type === 'union')
              : accounts;
        if (!filtered.length) {
          await reply('Aucun compte trouvé.', [], 'blase');
          return true;
        }
        if (args.includes('all') || args.includes('fiches')) {
          if (!perms.isOwner && !perms.isMother) {
            await reply(REFUSAL_NO_MANA, [], 'irritee');
            return true;
          }
          const top = filtered.slice(0, 15);
          for (let i = 0; i < top.length; i++) {
            const card = formatBankAccountSheet(top[i], i + 1);
            await sendRaw({ text: config.alwaysBold ? formatWhatsAppBold(card) : card });
          }
          await sendMoodSticker('fatiguee');
          return true;
        }
        const lines = filtered.slice(0, 20).map(
          (a, i) => `#${i + 1} @${a.pseudo} (${a.display_name}) : ${fmtAmount(a.ac, 'AC')} · ${fmtAmount(a.gem, 'GEM')}`
        );
        await reply(`🏦 Bank of Ganimede (${filtered.length})\n${lines.join('\n')}`, [], 'reflexive');
      } catch (err) {
        await reply(`Eh bah... ${err.message}`, [], 'fatiguee');
      }
      return true;
    }

    case 'credit':
    case 'debit': {
      if (!perms.isOwner && !perms.isMother) {
        await reply(REFUSAL_NO_MANA, [], 'irritee');
        return true;
      }
      const [mainPart, ...reasonParts] = argText.split('|');
      const tokens = mainPart.trim().split(/\s+/).filter(Boolean);
      if (tokens.length < 2) {
        await reply(`Usage : ${p}${cmd} <cible/@mention> <montant> [AC|GEM] [| motif]`, [], 'blase');
        return true;
      }
      let target = tokens[0];
      if (parsed.mentionedJids?.length) {
        const resolved = await resolveJidToPhone(sock, parsed.mentionedJids[0], groupMeta);
        if (resolved) target = resolved;
      }
      const amount = Math.abs(Math.trunc(Number(tokens[1])));
      const cur = normalizeCurrency(tokens[2] || 'AC') || 'AC';
      const reason = reasonParts.join('|').trim();
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        await reply('Montant entier positif attendu.', [], 'irritee');
        return true;
      }
      try {
        const res = await lowerTower.adjustBalance({
          actorPhone: senderPhone,
          targetQuery: target,
          currency: cur,
          delta: cmd === 'credit' ? amount : -amount,
          reason,
        });
        if (!res.ok) {
          await reply(`Tsiup... ${res.error}`, [], 'irritee');
          return true;
        }
        await reply(
          `C'est fait sur le site. @${res.player.pseudo} : ${cmd === 'credit' ? '+' : '-'}${fmtAmount(amount, cur)} → ${fmtAmount(res.newAc, 'AC')} · ${fmtAmount(res.newGem, 'GEM')}`,
          [],
          'contente'
        );
      } catch (err) {
        await reply(`Eh bah... ${err.message}`, [], 'irritee');
      }
      return true;
    }

    case 'depot':
    case 'pay':
    case 'transfert': {
      const tokens = args.filter(Boolean);
      if (tokens.length < 2) {
        await reply(`Usage : ${p}depot <cible/@mention> <montant> [AC|GEM]`, [], 'blase');
        return true;
      }
      let target = tokens[0];
      if (parsed.mentionedJids?.length) {
        const resolved = await resolveJidToPhone(sock, parsed.mentionedJids[0], groupMeta);
        if (resolved) target = resolved;
      }
      const amount = Math.trunc(Number(tokens[1]));
      const cur = normalizeCurrency(tokens[2] || 'AC') || 'AC';
      try {
        const res = await lowerTower.transferFunds({
          senderPhone,
          recipientQuery: target,
          currency: cur,
          amount,
        });
        if (!res.ok) {
          await reply(`Tsiup... ${res.error}`, [], 'irritee');
          return true;
        }
        await reply(
          `Envoyé : ${fmtAmount(amount, cur)} à @${res.to.pseudo}. Ton nouveau solde : ${fmtAmount(res.from.ac, 'AC')} · ${fmtAmount(res.from.gem, 'GEM')}`,
          [],
          'contente'
        );
      } catch (err) {
        await reply(`Eh bah... ${err.message}`, [], 'irritee');
      }
      return true;
    }

    case 'historique':
    case 'history': {
      let target = argText || senderPhone;
      if (parsed.mentionedJids?.length) {
        const resolved = await resolveJidToPhone(sock, parsed.mentionedJids[0], groupMeta);
        if (resolved) target = resolved;
      }
      try {
        const res = await lowerTower.getPlayerHistory({ targetQuery: target, senderPhone, limit: 10 });
        if (!res.ok) {
          await reply(res.error, [], 'indifferente');
          return true;
        }
        await reply(`🧾 Historique @${res.player.pseudo}\n${lowerTower.formatHistoryLines(res.entries)}`, [], 'reflexive');
      } catch (err) {
        await reply(`Eh bah... ${err.message}`, [], 'fatiguee');
      }
      return true;
    }

    case 'fiche':
    case 'sheet': {
      let target = argText || senderPhone;
      if (parsed.mentionedJids?.length) {
        const resolved = await resolveJidToPhone(sock, parsed.mentionedJids[0], groupMeta);
        if (resolved) target = resolved;
      }
      try {
        const res = await lowerTower.getPlayerSheet(target);
        if (!res.ok) {
          await reply(res.error, [], 'indifferente');
          return true;
        }
        await reply(res.sheet?.rendered_text || `Fiche vide pour @${res.player.pseudo}.`, [], 'blase');
      } catch (err) {
        await reply(`Eh bah... ${err.message}`, [], 'fatiguee');
      }
      return true;
    }

    case 'prets':
    case 'loans': {
      try {
        if (perms.isOwner || perms.isMother) {
          const status = ['pending', 'active', 'repaid', 'declined'].includes((args[0] || '').toLowerCase())
            ? args[0].toLowerCase()
            : 'pending';
          const res = await lowerTower.listLoans({ status, kind: status === 'pending' ? 'bank' : null });
          if (!res.loans.length) {
            await reply(`Aucun prêt (${status}).`, [], 'blase');
            return true;
          }
          const lines = res.loans.slice(0, 10).map(
            (l) => `• ${l.id.slice(0, 8)} @${l.borrower_pseudo} : ${fmtAmount(l.remaining, l.currency)} (${l.kind})`
          );
          await reply(`🏦 Prêts (${status})\n${lines.join('\n')}`, [], 'reflexive');
          return true;
        }
        const mine = await lowerTower.getMyLoans(senderPhone);
        if (!mine.ok) {
          await reply(mine.error, [], 'indifferente');
          return true;
        }
        if (!mine.loans.length) {
          await reply("T'as aucun prêt.", [], 'blase');
          return true;
        }
        const lines = mine.loans.slice(0, 10).map(
          (l) => `• [${l.status}] ${fmtAmount(l.remaining, l.currency)} / ${fmtAmount(l.principal, l.currency)} (${l.kind === 'bank' ? 'Banque' : '@' + l.counterpart_pseudo})`
        );
        await reply(lines.join('\n'), [], 'reflexive');
      } catch (err) {
        await reply(`Eh bah... ${err.message}`, [], 'fatiguee');
      }
      return true;
    }

    // ---- Bureautique ----
    case 'office':
    case 'bureautique': {
      await reply(
        [
          `Module bureautique :`,
          `• ${p}mail <contexte>, ${p}cr <notes>, ${p}resume, ${p}corriger <texte>, ${p}traduire <langue> <texte>`,
          `• ${p}doc <csv|md|txt> <nom> | <contenu> (export Excel UTF-8 / Markdown / Texte)`,
          `• Ou envoie un PDF / CSV / TXT et pose ta question directement.`,
        ].join('\n'),
        [],
        'blase'
      );
      return true;
    }

    case 'status':
    case 'keys':
    case 'ping': {
      const stats = memory.getStats();
      const chatSlots = chatRotator.getStatus();
      const learnSlots = learnRotator.getStatus();
      const formatSlots = (slots) =>
        slots.map((s) => {
          const icon = s.status === 'ready' || s.status === 'ok' ? '🟢' : s.status === 'rate_limited' ? '🟡' : '🔴';
          const cd = s.cooldownRemainingSec > 0 ? ` (${s.cooldownRemainingSec}s)` : '';
          return `${icon} #${s.index} (${s.masked}) ${s.successes}/${s.requests} ok, ${s.rateLimits}×429${cd}`;
        });

      let activeSessLabel = '—';
      try {
        const { creds } = readCurrentCredsSync(config.authDir);
        if (isRegisteredCreds(creds)) {
          const existing = memory.getWhatsappSessionByDeviceHash?.(computeDeviceHash(creds));
          activeSessLabel = existing?.session_id || deriveShortSessionId(creds, config.sessionName);
        }
      } catch {
        // ignore
      }

      const lines = [
        `📡 Diagnostic — ${config.botName}`,
        `• Uptime : ${formatUptime(Date.now() - startedAt)} | Modèle : ${config.geminiModel}`,
        `• Session WhatsApp : ${activeSessLabel} (${stats.whatsappSessions ?? 0} sauvegardée(s))`,
        `• Lower Tower DB : ${lowerTower?.isConfigured ? (lowerTower.hasAdminSession ? '🟢 Connectée (Admin)' : '🟡 Publique seule') : '🔴 Non configurée'}`,
        `• Mémoire SQLite : ${stats.messages} msgs | ${stats.chats} chats | ${stats.profiles} profils | ${stats.glossary} termes | ${stats.tasksPending} tâches | ${stats.stickers} stickers`,
        ``,
        `💬 Clés Conversations (${chatSlots.length})`,
        ...formatSlots(chatSlots),
        ``,
        `🧠 Clés Apprentissage (${learnSlots.length})`,
        ...formatSlots(learnSlots),
      ];
      await reply(lines.join('\n'), [], 'reflexive');
      return true;
    }

    case 'session':
    case 'sessionid':
    case 'sessions': {
      if (!perms.isOwner && !perms.isMother) {
        await reply(REFUSAL_NO_MANA, [], 'irritee');
        return true;
      }

      const sub = cmd === 'sessions' ? 'list' : (args[0] || '').toLowerCase();
      if (sub === 'list' || sub === 'liste') {
        const rows = memory.listWhatsappSessions?.(15) || [];
        if (!rows.length) {
          await reply('Aucune session WhatsApp sauvegardée.', [], 'blase');
          return true;
        }
        const lines = rows.map((r) => {
          const dt = r.last_connected_at
            ? new Intl.DateTimeFormat('fr-FR', {
                timeZone: config.timezone,
                day: '2-digit',
                month: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              }).format(new Date(r.last_connected_at))
            : '—';
          return `• ${r.session_id} (+${r.phone || '?'}) [${r.status}] — ${dt}`;
        });
        await reply(`🔐 Sessions sauvegardées (${rows.length})\n${lines.join('\n')}`, [], 'reflexive');
        return true;
      }

      try {
        const exported = exportSessionFromAuthDir(config.authDir, {
          memory,
          customSessionId: config.sessionName,
          sessionFilePath: config.sessionFile,
          status: 'active',
        });

        if (sub === 'backup' || sub === 'save') {
          await reply(
            `Session sauvegardée : ${exported.sessionId} (+${exported.phone || '?'}). Fichier : ${config.sessionFile}`,
            [],
            'contente'
          );
          return true;
        }

        const dmJid = isGroup ? (senderPhone ? `${senderPhone}@s.whatsapp.net` : '') : chatId;
        if (!dmJid) {
          await reply(`Envoie ${p}session en message privé pour recevoir ton SESSION_ID.`, [], 'irritee');
          return true;
        }

        const infoMsg = [
          `🔐 Session ${config.botName}`,
          `• ID court : ${exported.sessionId}`,
          `• Numéro : +${exported.phone || '?'}`,
          `• Reconnexion locale : npm start -- --session ${exported.sessionId}`,
          `• Reconnexion sur nouveau Termux : mets SESSION_ID=<token ci-dessous> dans .env (ou --session <token>).`,
        ].join('\n');

        const sendToDm = async (payload, options = undefined) => {
          const msg = await sock.sendMessage(dmJid, payload, options);
          botTracker?.record(msg, dmJid, payload?.text || '');
          return msg;
        };

        const formattedInfo = config.alwaysBold ? formatWhatsAppBold(infoMsg) : infoMsg;
        await sendToDm({ text: formattedInfo }, isGroup ? undefined : { quoted: baileysMsg });
        // Token envoyé brut sans gras (*...*) pour copier-coller fiable
        await sendToDm({ text: exported.portableToken });

        if (isGroup) {
          await reply(`Je t'ai envoyé ton SESSION_ID en privé.`, [], 'blase');
        } else {
          await sendMoodSticker('blase');
        }
      } catch (err) {
        await reply(`Tsiup... impossible d'exporter la session : ${err.message}`, [], 'irritee');
      }
      return true;
    }

    // ---- Tâches & Rappels ----
    case 'task':
    case 'tache':
    case 'todo':
    case 'addtask': {
      if (!argText) {
        await reply(`Usage : ${p}task <titre> [| échéance] [| priorité] [| catégorie]`, [], 'blase');
        return true;
      }
      const segments = argText.split('|').map((s) => s.trim()).filter(Boolean);
      const title = segments[0];
      let dueAt = null;
      let priority = 'normale';
      let category = 'general';
      let notes = '';

      if (segments[1]) {
        const parsedDue = parseDueDate(segments[1]);
        if (parsedDue) dueAt = parsedDue;
        else if (['basse', 'normale', 'haute', 'urgente', 'low', 'high', 'urgent'].includes(segments[1].toLowerCase())) {
          priority = normalizePriority(segments[1]);
        } else notes = segments[1];
      }
      if (segments[2]) {
        if (['basse', 'normale', 'haute', 'urgente', 'low', 'high', 'urgent', 'normal', 'importante'].includes(segments[2].toLowerCase())) {
          priority = normalizePriority(segments[2]);
        } else category = segments[2];
      }
      if (segments[3]) category = segments[3];

      const task = memory.createTask({ chatId, ownerId: senderId, ownerName: senderName, title, notes, priority, category, dueAt });
      const dueStr = task.due_at ? ` — pour ${formatDueDate(task.due_at, config.timezone)}` : '';
      await reply(`Noté (#${task.id}) : ${task.title}${dueStr}`, [], 'contente');
      return true;
    }

    case 'remind':
    case 'rappelle': {
      if (!argText.includes('|')) {
        await reply(`Usage : ${p}remind <délai ou date> | <message> (ex: dans 2h | Pause)`, [], 'blase');
        return true;
      }
      const [rawWhen, ...msgParts] = argText.split('|');
      const dueAt = parseDueDate(rawWhen.trim());
      const title = msgParts.join('|').trim();
      if (!dueAt || !title) {
        await reply('Date/délai pas clair ou message vide.', [], 'irritee');
        return true;
      }
      const task = memory.createTask({ chatId, ownerId: senderId, ownerName: senderName, title, priority: 'haute', category: 'rappel', dueAt });
      await reply(`Rappel calé (#${task.id}) : ${task.title} (${formatDueDate(task.due_at, config.timezone)})`, [], 'contente');
      return true;
    }

    case 'tasks':
    case 'taches':
    case 'todos':
    case 'rappel':
    case 'rappels': {
      const flag = (args[0] || '').toLowerCase();
      let status = 'pending';
      let ownerId = null;
      let title = 'Tâches mémorisées';

      if (['all', 'toutes', 'tout'].includes(flag)) {
        status = 'all';
        title = 'Toutes les tâches';
      } else if (['done', 'faites', 'terminees'].includes(flag)) {
        status = 'done';
        title = 'Tâches terminées';
      } else if (['mine', 'moi', 'mes'].includes(flag)) {
        ownerId = senderId;
        title = `Tâches de ${senderName}`;
      }

      let tasks = memory.listTasks(chatId, { status, ownerId, limit: 30 });
      if (flag === 'urgent' || flag === 'urgentes') {
        tasks = tasks.filter((t) => t.priority === 'urgente' || t.priority === 'haute');
        title = 'Tâches urgentes';
      }
      await reply(formatTaskList(tasks, { timezone: config.timezone, title, showOwner: isGroup && !ownerId }), [], 'reflexive');
      return true;
    }

    case 'done':
    case 'fait':
    case 'terminer': {
      if (!argText) {
        await reply(`Usage : ${p}done <id ou mot-clé>`, [], 'blase');
        return true;
      }
      const id = Number.parseInt(argText, 10);
      const updated =
        Number.isInteger(id) && String(id) === argText
          ? memory.updateTaskStatus(chatId, id, 'done')
          : memory.completeTaskByTitle(chatId, argText);
      await reply(
        updated ? `Ok, tâche #${updated.id} bouclée : ${updated.title}` : 'Introuvable ou déjà faite.',
        [],
        updated ? 'contente' : 'indifferente'
      );
      return true;
    }

    case 'deltask':
    case 'suptache': {
      const id = Number.parseInt(args[0], 10);
      if (!Number.isInteger(id)) {
        await reply(`Usage : ${p}deltask <id>`, [], 'blase');
        return true;
      }
      const ok = memory.deleteTask(chatId, id);
      await reply(ok ? `Tâche #${id} supprimée.` : `Aucune tâche #${id}.`, [], ok ? 'contente' : 'indifferente');
      return true;
    }

    case 'cleartasks': {
      const count = memory.clearDoneTasks(chatId);
      await reply(`${count} tâche(s) terminée(s) nettoyée(s).`, [], 'blase');
      return true;
    }

    // ---- Bureautique directe ----
    case 'doc': {
      if (!argText.includes('|')) {
        await reply(`Usage : ${p}doc <csv|md|txt> <nom_fichier> | <contenu>`, [], 'blase');
        return true;
      }
      const [headerPart, ...contentParts] = argText.split('|');
      const headerTokens = headerPart.trim().split(/\s+/);
      const format = (headerTokens[0] || 'txt').toLowerCase();
      const rawName = headerTokens.slice(1).join('_') || 'document_anby';
      const content = contentParts.join('|').replace(/\\n/g, '\n').trim();
      if (!content) {
        await reply('Contenu vide.', [], 'irritee');
        return true;
      }
      const doc = buildDocumentAttachment({ fileName: rawName, format, content });
      const cap = config.alwaysBold ? formatWhatsAppBold(doc.fileName) : doc.fileName;
      await sendRaw(
        { document: doc.buffer, fileName: doc.fileName, mimetype: doc.mimetype, caption: cap },
        { quoted: baileysMsg }
      );
      await sendMoodSticker('blase');
      return true;
    }

    case 'mail':
    case 'cr':
    case 'resume':
    case 'resumer':
    case 'corriger':
    case 'traduire': {
      if (!gemini) return false;
      const sourceText = argText || parsed.quotedText;
      if (!sourceText) {
        await reply(`Mets un texte ou réponds à un message avec ${p}${cmd}.`, [], 'blase');
        return true;
      }
      const taskInstructions = {
        mail: `Rédige un e-mail professionnel clair (Objet, formule d'appel, corps concis, politesse) basé sur : ${sourceText}`,
        cr: `Transforme ces notes en compte-rendu structuré :\n${sourceText}`,
        resume: `Fais un résumé clair et concis de ce texte :\n${sourceText}`,
        resumer: `Fais un résumé clair et concis de ce texte :\n${sourceText}`,
        corriger: `Corrige l'orthographe et la grammaire de ce texte :\n${sourceText}`,
        traduire: `Traduis fidèlement ce texte (précision demandée ou FR/EN selon la source) :\n${sourceText}`,
      };

      await sock.sendPresenceUpdate('composing', chatId).catch(() => {});
      const sys = buildAnbySystemPrompt({
        motherNumber: config.motherNumber,
        senderName,
        senderPhone,
        role: perms.isMother ? 'ta mère' : perms.isOwner ? 'owner' : 'membre',
        isGroup,
        timezone: config.timezone,
      });
      const { text } = await gemini.generateWithTools({
        systemInstruction: sys,
        contents: [{ role: 'user', parts: [{ text: taskInstructions[cmd] }] }],
        tools: [],
        maxOutputTokens: 1400,
        temperature: 0.4,
      });
      const parsedOut = safeJson(text);
      const replyText = parsedOut?.reply || text || 'Rien produit.';
      await reply(replyText, [], parsedOut?.mood || 'reflexive');
      return true;
    }

    // ---- Maths ----
    case 'calc':
    case 'math': {
      if (!argText) {
        await reply(`Usage : ${p}calc <expression>`, [], 'blase');
        return true;
      }
      const res = evaluateMath(argText);
      await reply(res.ok ? `${res.expression} = ${res.result}` : `Tsiup... ${res.error}`, [], res.ok ? 'reflexive' : 'irritee');
      return true;
    }

    case 'deriv':
    case 'derivee': {
      if (!argText) {
        await reply(`Usage : ${p}deriv <expression>`, [], 'blase');
        return true;
      }
      const res = computeDerivative(argText, 'x');
      await reply(res.ok ? `f'(x) = ${res.derivative}` : `Tsiup... ${res.error}`, [], res.ok ? 'reflexive' : 'irritee');
      return true;
    }

    // ---- Stickers ----
    case 'sticker':
    case 's': {
      const target = await downloadTargetMedia(baileysMsg, parsed, 'any');
      if (!target) {
        await reply(`Envoie ou réponds à une image/GIF/vidéo avec ${p}sticker.`, [], 'blase');
        return true;
      }
      try {
        const crop = args.includes('crop') || args.includes('c');
        const webpBuf = target.isWebp
          ? target.buffer
          : await mediaToSticker(target.buffer, {
              isAnimated: target.isAnimated,
              inputExt: target.ext,
              packName: config.stickerPack,
              authorName: config.stickerAuthor,
              tmpDir: `${config.dataDir}/tmp`,
              cropSquare: crop,
            });
        await sendRaw({ sticker: webpBuf }, { quoted: baileysMsg });
      } catch (err) {
        await reply(`Conversion sticker bloquée : ${err.message}`, [], 'fatiguee');
      }
      return true;
    }

    case 'savesticker': {
      const mood = (args[0] || 'blase').toLowerCase();
      const target = await downloadTargetMedia(baileysMsg, parsed, 'any');
      if (!target) {
        await reply(`Réponds à un sticker ou une image avec ${p}savesticker <humeur>.`, [], 'blase');
        return true;
      }
      try {
        const saved = await stickerLibrary.saveSticker(target.buffer, {
          mood,
          isWebp: target.isWebp,
          isAnimated: target.isAnimated,
          inputExt: target.ext,
          addedBy: senderId,
        });
        await reply(`Sticker enregistré dans ${saved.mood} (${Math.round(saved.size / 1024)} Ko).`, [], 'contente');
      } catch (err) {
        await reply(`Impossible de sauver le sticker : ${err.message}`, [], 'irritee');
      }
      return true;
    }

    case 'stickers': {
      const counts = stickerLibrary.getMoodSummary();
      if (!counts.length) {
        await reply(`Aucun sticker trouvé.`, [], 'fatiguee');
      } else {
        await reply(`Stickers (${config.stickerPack}) :\n${counts.map((c) => `• ${c.mood} : ${c.count}`).join('\n')}`, [], 'blase');
      }
      return true;
    }

    // ---- Mémoire & Apprentissage ----
    case 'memory':
    case 'memoire': {
      const gCtx = memory.getGroupContext(chatId);
      const gloss = memory.getGlossary(chatId, 10);
      const profiles = memory.getUserProfiles(chatId, 6);
      const summary = memory.getChatSummaryRow(chatId)?.summary || '';
      const rel = memory.getUserRelation(senderPhone);

      const lines = [`🧠 Mémoire (${isGroup ? 'groupe' : 'privé'}) — ton affinité : ${rel.affinity}/100`];
      if (gCtx?.dominant_lang) lines.push(`• Langues : ${gCtx.dominant_lang}`);
      if (gCtx?.summary) lines.push(`• Ambiance : ${gCtx.summary}`);
      if (gCtx?.social_norms) lines.push(`• Codes sociaux : ${gCtx.social_norms}`);
      if (gCtx?.culture) lines.push(`• Culture : ${gCtx.culture}`);
      if (gCtx?.critical_notes) lines.push(`• Repères critiques : ${gCtx.critical_notes}`);
      if (summary) lines.push(`\nRésumé long-terme :\n${summary}`);
      if (profiles.length) {
        lines.push(`\nMembres :`);
        for (const u of profiles) lines.push(`• ${u.display_name || extractNumber(u.user_id)} : ${u.facts || u.preferred_lang || 'connu'}`);
      }
      if (gloss.length) {
        lines.push(`\nLexique :`);
        for (const g of gloss) lines.push(`• ${g.term}${g.language ? ` [${g.language}]` : ''} : ${g.meaning}`);
      }
      await reply(lines.join('\n'), [], 'reflexive');
      return true;
    }

    case 'learn':
    case 'apprends': {
      if (!argText.includes('=')) {
        await reply(`Usage : ${p}learn <terme> = <sens>`, [], 'blase');
        return true;
      }
      const [rawTerm, ...rest] = argText.split('=');
      const term = rawTerm.trim();
      const meaning = rest.join('=').trim();
      if (!term || !meaning) {
        await reply('Donne le terme et le sens.', [], 'irritee');
        return true;
      }
      memory.upsertGlossaryTerm(chatId, { term, meaning });
      await reply(`Ok, noté : ${term} = ${meaning}`, [], 'contente');
      return true;
    }

    case 'forget':
    case 'oublie': {
      if (isGroup && !perms.senderIsAdmin) {
        await reply(REFUSAL_NO_MANA, [], 'irritee');
        return true;
      }
      memory.clearChatMessages(chatId);
      await reply('Historique récent effacé. Le lexique et les profils restent.', [], 'blase');
      return true;
    }

    // ---- Gestion de groupe ----
    case 'add': {
      const targets = resolveTargetJids({ mentionedJids: parsed.mentionedJids, rawArgs: args });
      const res = await groupActions.addMembers({ sock, chatId, perms, targets });
      await reply(res.ok ? res.message : res.error, res.mentions || [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'kick':
    case 'remove': {
      const targets = resolveTargetJids({ mentionedJids: parsed.mentionedJids, rawArgs: args, quotedSender: parsed.quotedParticipant });
      const res = await groupActions.removeMembers({ sock, chatId, perms, targets, botUser: sock.user, ownerNumbers: config.owners });
      await reply(res.ok ? res.message : res.error, res.mentions || [], res.ok ? 'blase' : 'irritee');
      return true;
    }
    case 'promote': {
      const targets = resolveTargetJids({ mentionedJids: parsed.mentionedJids, rawArgs: args, quotedSender: parsed.quotedParticipant });
      const res = await groupActions.promoteMembers({ sock, chatId, perms, targets });
      await reply(res.ok ? res.message : res.error, res.mentions || [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'demote': {
      const targets = resolveTargetJids({ mentionedJids: parsed.mentionedJids, rawArgs: args, quotedSender: parsed.quotedParticipant });
      const res = await groupActions.demoteMembers({ sock, chatId, perms, targets });
      await reply(res.ok ? res.message : res.error, res.mentions || [], res.ok ? 'blase' : 'irritee');
      return true;
    }
    case 'close':
    case 'fermer': {
      const res = await groupActions.closeGroup({ sock, chatId, perms });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'blase' : 'irritee');
      return true;
    }
    case 'open':
    case 'ouvrir': {
      const res = await groupActions.openGroup({ sock, chatId, perms });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'lock': {
      const res = await groupActions.setGroupLock({ sock, chatId, perms, locked: true });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'blase' : 'irritee');
      return true;
    }
    case 'unlock': {
      const res = await groupActions.setGroupLock({ sock, chatId, perms, locked: false });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'setname':
    case 'subject':
    case 'nom': {
      const res = await groupActions.setGroupSubject({ sock, chatId, perms, subject: argText });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'setdesc':
    case 'desc': {
      const res = await groupActions.setGroupDescription({ sock, chatId, perms, description: argText });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'setpp':
    case 'pp': {
      const img = await downloadTargetMedia(baileysMsg, parsed, 'image');
      const res = await groupActions.setGroupPicture({ sock, chatId, perms, imageBuffer: img?.buffer });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'del':
    case 'delete':
    case 'sup': {
      const quotedKey = parsed.contextInfo?.stanzaId
        ? {
            remoteJid: chatId,
            id: parsed.contextInfo.stanzaId,
            participant: parsed.contextInfo.participant,
            fromMe: Boolean(
              (botTracker?.hasMessageId(parsed.contextInfo.stanzaId)) ||
              (parsed.contextInfo.participant && isBotId(parsed.contextInfo.participant, botIds))
            ),
          }
        : null;
      const res = await groupActions.deleteMessage({ sock, chatId, perms, quotedKey });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'blase' : 'irritee');
      return true;
    }
    case 'creategroup':
    case 'creergroupe': {
      const numbers = args.filter((a) => /^\+?\d{8,15}$/.test(a));
      const nameParts = args.filter((a) => !/^\+?\d{8,15}$/.test(a) && !a.startsWith('@'));
      const res = await groupActions.createGroup({
        sock,
        perms,
        name: nameParts.join(' ').trim() || 'Nouveau groupe',
        numbers,
        mentionedJids: parsed.mentionedJids,
      });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'join':
    case 'rejoindre': {
      const res = await groupActions.joinGroup({ sock, perms, link: argText });
      await reply(res.ok ? res.message : res.error, [], res.ok ? 'contente' : 'irritee');
      return true;
    }
    case 'leave':
    case 'quitter': {
      const res = await groupActions.leaveGroup({ sock, chatId, perms });
      if (!res.ok) await reply(res.error, [], 'irritee');
      return true;
    }
    case 'tagall':
    case 'everyone': {
      const res = await groupActions.tagAll({ chatId, perms, participants: perms.participants, note: argText, hidden: false });
      await reply(res.ok ? res.message : res.error, res.mentions || [], res.ok ? 'blase' : 'irritee');
      return true;
    }
    case 'hidetag':
    case 'tag': {
      const res = await groupActions.tagAll({ chatId, perms, participants: perms.participants, note: argText, hidden: true });
      await reply(res.ok ? res.message : res.error, res.mentions || [], res.ok ? 'blase' : 'irritee');
      return true;
    }
    case 'groupinfo':
    case 'info': {
      if (!isGroup) {
        await reply('Uniquement dans un groupe.', [], 'blase');
        return true;
      }
      const meta = await sock.groupMetadata(chatId);
      const res = groupActions.formatGroupInfo(meta);
      await reply(res.ok ? res.message : res.error, [], 'reflexive');
      return true;
    }

    default:
      return false;
  }
}
