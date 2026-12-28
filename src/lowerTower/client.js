import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { createLogger } from '../utils/logger.js';
import { digits } from '../utils/json.js';
import { normalizePhone, phoneToAuthEmail } from '../utils/jid.js';

const log = createLogger('lower-tower');

export const PLAYER_CLASSES = ['Swimer', 'Silent', 'Dante', 'Stamer', 'Bolter'];

const TYPE_LABELS = {
  deposit: 'Dépôt',
  p2p_loan_disbursement: 'Prêt',
  p2p_loan_repayment: 'Remboursement',
  bank_loan_disbursement: 'Prêt banque',
  bank_loan_repayment: 'Remboursement banque',
  admin_credit: 'Crédit officiel',
  admin_debit: 'Débit officiel',
  shop_purchase: 'Achat boutique',
  item_sale: 'Vente entre joueurs',
  union_contribution: 'Apport compte commun',
  union_dissolution_payout: 'Part après dissociation',
  union_penalty: 'Pénalité dissociation',
};

export const fmtBank = (n) => {
  const v = Math.trunc(Number(n) || 0);
  return (v < 0 ? '-' : '') + String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
};

export const fmtAmount = (n, currency = 'AC') => {
  const label = String(currency).toUpperCase() === 'GEM' ? 'Gems' : 'AC';
  return `${fmtBank(n)} ${label}`;
};

export const fmtDateFr = (iso) => {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      timeZone: 'Africa/Douala',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(iso));
  } catch {
    return String(iso).slice(0, 10);
  }
};

export const fmtDateTimeFr = (iso) => {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      timeZone: 'Africa/Douala',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
};

export function normalizeCurrency(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'GEM' || s === 'GEMS' || s === '💎') return 'GEM';
  if (s === 'AC' || s === 'ABYSS' || s === 'ABYSS COINS' || s === 'COINS' || s === '🪙') return 'AC';
  return null;
}

export function normalizePlayerClass(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return PLAYER_CLASSES.find((c) => c.toLowerCase() === s) || null;
}

export function formatBankAccountSheet(a, rank = null) {
  const rankLine = rank ? ` (#${rank})` : '';
  const unionTag = a.account_type === 'union' ? ' [Compte commun]' : '';
  return `↤♖︎𝗟𝗢𝗪𝗘𝗥 𝗧𝗢𝗪𝗘𝗥♖︎↦${rankLine}
-- -- -- -- -- -- -- -- -- -- -- -- -- -- -- --
> 𝘞𝘢𝘭𝘭𝘦𝘵 𝘱𝘭𝘢𝘺𝘦𝘳𝘴💳${unionTag}
══════════════════
|• ℕ𝕠𝕞: *${a.display_name || '—'}*
|• ℙ𝕤𝕖𝕦𝕕𝕠: *@${a.pseudo || '—'}*
|• ℂ𝕝𝕒𝕤𝕤𝕖: *${a.class || '—'}*${a.phone ? `\n|• 𝕚𝕕: +${digits(a.phone)}` : ''}
-- -- -- -- -- -- -- -- -- -- -- -- -- -- -- --
|• 𝔾𝕖𝕞: *${fmtBank(a.gem)}💎*
|• 𝔸𝕓𝕪𝕤𝕤 𝕔𝕠𝕚𝕟𝕤: *${fmtBank(a.ac)}🪙*
══════════════════
𝕌𝕡𝕕𝕒𝕥𝕖 𝕓𝕪: _*${a.updated_by || 'LOWER TOWER'}*_
𝔻𝕒𝕥𝕖 𝕦𝕡𝕕𝕒𝕥𝕖: \`${fmtDateFr(a.updated_at)}\`
══════════════════
-                 𝙻𝙾𝚆𝙴𝚁 𝚃𝙾𝚆𝙴𝚁`;
}

/**
 * Client connecté directement à la base Supabase de lower-tower-site.
 * Appelle exclusivement les RPC officielles du site afin que toute opération
 * effectuée sur WhatsApp soit immédiatement reflétée sur le site.
 */
export class LowerTowerClient {
  constructor({
    supabaseUrl,
    supabaseKey,
    admins = [],
    memory = null,
    allowAssistedTransfer = true,
    updateBy = 'L. Lycoris',
    clientFactory = null,
  } = {}) {
    this.supabaseUrl = (supabaseUrl || '').trim();
    this.supabaseKey = (supabaseKey || '').trim();
    this.adminsConfig = Array.isArray(admins) ? admins : [];
    this.memory = memory;
    this.allowAssistedTransfer = allowAssistedTransfer;
    this.updateBy = updateBy;
    this.clientFactory =
      clientFactory ||
      ((url, key, opts) =>
        createClient(url, key, {
          auth: { persistSession: false, autoRefreshToken: true, ...(opts?.auth || {}) },
        }));

    this.anonSb = null;
    this.adminSessions = new Map(); // normalized whatsappPhone -> { sb, userId, role, permissions, entry }
    this.defaultAdmin = null;
    this.initialized = false;
  }

  get isConfigured() {
    return Boolean(this.supabaseUrl && this.supabaseKey);
  }

  get hasAdminSession() {
    return Boolean(this.defaultAdmin || this.adminSessions.size > 0);
  }

  async init() {
    if (!this.isConfigured) {
      log.warn('SUPABASE_URL ou SUPABASE_PUBLISHABLE_KEY manquant : intégration Lower Tower en mode hors-ligne.');
      return { connected: false, admins: 0 };
    }

    this.anonSb = this.clientFactory(this.supabaseUrl, this.supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    let connectedAdmins = 0;
    for (const entry of this.adminsConfig) {
      if (!entry?.phone || !entry?.password) continue;
      try {
        const session = await this._loginAdminEntry(entry);
        const waPhone = normalizePhone(entry.whatsapp_phone || entry.phone) || digits(entry.whatsapp_phone || entry.phone);
        if (waPhone) this.adminSessions.set(waPhone, session);
        if (!this.defaultAdmin) this.defaultAdmin = session;
        connectedAdmins += 1;
        log.info(`Compte admin Lower Tower connecté (${session.role}, ${session.permissions.length} perms).`);
      } catch (err) {
        log.error(`Connexion admin Lower Tower échouée (${entry.phone}): ${err.message}`);
      }
    }

    this.initialized = true;
    return { connected: true, admins: connectedAdmins };
  }

  async _loginAdminEntry(entry) {
    const sb = this.clientFactory(this.supabaseUrl, this.supabaseKey);
    const phone = normalizePhone(entry.phone) || digits(entry.phone);
    const email = phoneToAuthEmail(phone);
    const { data, error } = await sb.auth.signInWithPassword({ email, password: entry.password });
    if (error) throw new Error(error.message);

    const perms = await this._rpc(sb, 'my_permissions');
    const p = Array.isArray(perms) ? perms[0] : perms;
    if (!p || p.role === 'player') {
      throw new Error(`Le compte ${phone} n'est ni OWNER ni ADMIN sur lower-tower-site.`);
    }
    return {
      sb,
      userId: data.user.id,
      role: p.role,
      permissions: p.permissions || [],
      entry,
    };
  }

  async _rpc(sb, name, args = {}) {
    const { data, error } = await sb.rpc(name, args);
    if (error) throw new Error(error.message);
    return data;
  }

  async _getAdminSession(actorPhone = null) {
    if (!this.isConfigured) {
      throw new Error('Base Lower Tower non configurée (SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY).');
    }
    const norm = actorPhone ? normalizePhone(actorPhone) || digits(actorPhone) : null;
    const session = (norm && this.adminSessions.get(norm)) || this.defaultAdmin;
    if (!session) {
      throw new Error('Aucun compte administrateur Lower Tower connecté. Configure LOWER_TOWER_ADMIN_PHONE et LOWER_TOWER_ADMIN_PASSWORD dans .env.');
    }
    return session;
  }

  async _execAdminRpc(actorPhone, fnName, args = {}) {
    const session = await this._getAdminSession(actorPhone);
    try {
      return await this._rpc(session.sb, fnName, args);
    } catch (err) {
      // Re-connexion transparente si le JWT admin a expiré
      if (/jwt|expired|not authenticated|permission/i.test(String(err.message)) && session.entry) {
        const refreshed = await this._loginAdminEntry(session.entry);
        Object.assign(session, refreshed);
        return await this._rpc(session.sb, fnName, args);
      }
      throw err;
    }
  }

  // ---------- Liaison / Sessions Joueurs (Site Auth) ----------

  async linkPlayerAccount({ whatsappPhone, password }) {
    if (!this.isConfigured) throw new Error('Base Lower Tower non configurée.');
    const phone = normalizePhone(whatsappPhone) || digits(whatsappPhone);
    if (!phone) throw new Error('Numéro WhatsApp invalide.');

    const sb = this.clientFactory(this.supabaseUrl, this.supabaseKey);
    const { data, error } = await sb.auth.signInWithPassword({
      email: phoneToAuthEmail(phone),
      password: String(password || ''),
    });
    if (error) throw new Error(`Connexion refusée : ${error.message}`);

    const { data: profile } = await sb
      .from('profiles')
      .select('id, display_name, pseudo, class, level, status')
      .eq('id', data.user.id)
      .maybeSingle();

    this.memory?.saveLowerTowerSession({
      phone,
      userId: data.user.id,
      pseudo: profile?.pseudo || '',
      displayName: profile?.display_name || '',
      accessToken: data.session?.access_token || '',
      refreshToken: data.session?.refresh_token || '',
    });

    return {
      userId: data.user.id,
      pseudo: profile?.pseudo || '',
      displayName: profile?.display_name || '',
      class: profile?.class || '',
      level: profile?.level || 1,
    };
  }

  unlinkPlayerAccount(whatsappPhone) {
    const phone = normalizePhone(whatsappPhone) || digits(whatsappPhone);
    return Boolean(this.memory?.deleteLowerTowerSession(phone));
  }

  async _getPlayerClient(whatsappPhone) {
    if (!this.isConfigured) throw new Error('Base Lower Tower non configurée.');
    const phone = normalizePhone(whatsappPhone) || digits(whatsappPhone);
    const saved = this.memory?.getLowerTowerSession(phone);
    if (!saved || !saved.refresh_token) return null;

    const sb = this.clientFactory(this.supabaseUrl, this.supabaseKey);
    const { data, error } = await sb.auth.setSession({
      access_token: saved.access_token,
      refresh_token: saved.refresh_token,
    });
    if (error || !data?.session) {
      this.memory?.deleteLowerTowerSession(phone);
      return null;
    }
    if (data.session.access_token !== saved.access_token || data.session.refresh_token !== saved.refresh_token) {
      this.memory?.saveLowerTowerSession({
        phone,
        userId: saved.user_id,
        pseudo: saved.pseudo,
        displayName: saved.display_name,
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
      });
    }
    return { sb, userId: saved.user_id, pseudo: saved.pseudo, displayName: saved.display_name };
  }

  // ---------- Lecture publique & recherche de joueurs ----------

  async listBankAccounts() {
    if (!this.isConfigured) throw new Error('Base Lower Tower non configurée.');
    const sb = this.defaultAdmin?.sb || this.anonSb;
    return (await this._rpc(sb, 'bank_accounts')) || [];
  }

  async listPlayers({ search = '', status = null, limit = 100, offset = 0 } = {}) {
    return (
      (await this._execAdminRpc(null, 'admin_list_players', {
        _search: search || '',
        ...(status ? { _status: status } : {}),
        _limit: limit,
        _offset: offset,
      })) || []
    );
  }

  async resolvePlayer(query) {
    const raw = String(query || '').trim();
    const clean = raw.replace(/^@/, '').trim();
    if (!clean) return null;

    const queryDigits = digits(clean);
    const queryNormPhone = normalizePhone(clean);

    // 1) Recherche complète via admin_list_players si une session admin est active
    if (this.hasAdminSession) {
      const candidates = await this.listPlayers({ search: '', limit: 250, offset: 0 });
      const lower = clean.toLowerCase();

      // Priorité : ID exact, téléphone exact, pseudo exact, nom exact, puis correspondance partielle
      const byId = candidates.find((p) => p.id === clean);
      if (byId) return byId;

      if (queryDigits.length >= 7) {
        const byPhone = candidates.find((p) => {
          const pd = digits(p.phone);
          const pNorm = normalizePhone(p.phone);
          return pd === queryDigits || (queryNormPhone && pNorm && pNorm === queryNormPhone);
        });
        if (byPhone) return byPhone;
      }

      const byPseudoExact = candidates.find((p) => String(p.pseudo || '').toLowerCase() === lower);
      if (byPseudoExact) return byPseudoExact;

      const byNameExact = candidates.find((p) => String(p.display_name || '').toLowerCase() === lower);
      if (byNameExact) return byNameExact;

      const byPartial = candidates.find(
        (p) =>
          String(p.pseudo || '').toLowerCase().includes(lower) ||
          String(p.display_name || '').toLowerCase().includes(lower) ||
          (queryDigits.length >= 6 && digits(p.phone).includes(queryDigits))
      );
      if (byPartial) return byPartial;
      return null;
    }

    // 2) Fallback public via bank_accounts + public_profiles
    const accounts = await this.listBankAccounts();
    const lower = clean.toLowerCase();
    const match = accounts.find(
      (a) =>
        a.account_id === clean ||
        String(a.pseudo || '').toLowerCase() === lower ||
        String(a.display_name || '').toLowerCase() === lower ||
        String(a.pseudo || '').toLowerCase().includes(lower) ||
        String(a.display_name || '').toLowerCase().includes(lower)
    );
    if (!match) return null;
    return {
      id: match.account_id,
      display_name: match.display_name,
      pseudo: match.pseudo,
      class: match.class,
      ac: match.ac,
      gem: match.gem,
      updated_at: match.updated_at,
      updated_by: match.updated_by,
      account_type: match.account_type,
      status: 'active',
    };
  }

  async getWalletCard(targetQuery) {
    const player = await this.resolvePlayer(targetQuery);
    if (!player) return { ok: false, code: 'not_found', error: `Aucun compte trouvé pour "${targetQuery}".` };

    const accounts = await this.listBankAccounts().catch(() => []);
    const idx = accounts.findIndex((a) =>
      player.union_id
        ? a.account_type === 'union' && a.account_id === player.union_id
        : a.account_type !== 'union' && a.account_id === player.id
    );
    const bankRow = idx >= 0 ? accounts[idx] : null;
    const rank = idx >= 0 ? idx + 1 : null;

    const merged = {
      account_type: bankRow?.account_type || (player.union_id ? 'union' : 'player'),
      account_id: bankRow?.account_id || player.id,
      display_name: player.display_name || bankRow?.display_name,
      pseudo: player.pseudo || bankRow?.pseudo,
      class: player.class || bankRow?.class,
      phone: player.phone || '',
      gem: bankRow ? bankRow.gem : player.gem,
      ac: bankRow ? bankRow.ac : player.ac,
      updated_at: bankRow?.updated_at || new Date().toISOString(),
      updated_by: bankRow?.updated_by || this.updateBy,
    };

    return {
      ok: true,
      player,
      account: merged,
      rank,
      formatted: formatBankAccountSheet(merged, rank),
    };
  }

  // ---------- Opérations bancaires (synchronisées immédiatement sur le site) ----------

  async adjustBalance({ actorPhone = null, targetQuery, currency = 'AC', delta = 0, reason = '' }) {
    const cur = normalizeCurrency(currency);
    if (!cur) return { ok: false, code: 'invalid_currency', error: 'Monnaie invalide (AC ou GEM attendu).' };
    const amount = Math.trunc(Number(delta));
    if (!Number.isSafeInteger(amount) || amount === 0) {
      return { ok: false, code: 'invalid_amount', error: 'Montant entier non nul requis.' };
    }

    const player = await this.resolvePlayer(targetQuery);
    if (!player) return { ok: false, code: 'not_found', error: `Aucun joueur trouvé pour "${targetQuery}".` };

    const direction = amount > 0 ? 'credit' : 'debit';
    const absAmount = Math.abs(amount);
    const finalReason = String(reason || '').trim() || `${direction === 'credit' ? 'Crédit' : 'Débit'} via Anby (WhatsApp)`;

    const txId = await this._execAdminRpc(actorPhone, 'admin_adjust_balance', {
      _user_id: player.id,
      _currency: cur,
      _amount: absAmount,
      _direction: direction,
      _reason: finalReason.slice(0, 240),
      _confirm: true,
    });

    const refreshed = await this.resolvePlayer(player.id);
    return {
      ok: true,
      transactionId: txId,
      player: refreshed || player,
      currency: cur,
      direction,
      amount: absAmount,
      newAc: refreshed?.ac ?? player.ac,
      newGem: refreshed?.gem ?? player.gem,
    };
  }

  async transferFunds({ senderPhone, recipientQuery, currency = 'AC', amount = 0 }) {
    const cur = normalizeCurrency(currency);
    if (!cur) return { ok: false, code: 'invalid_currency', error: 'Monnaie invalide (AC ou GEM attendu).' };
    const cleanAmount = Math.trunc(Number(amount));
    if (!Number.isSafeInteger(cleanAmount) || cleanAmount <= 0) {
      return { ok: false, code: 'invalid_amount', error: 'Montant entier positif requis.' };
    }

    const sender = await this.resolvePlayer(senderPhone);
    if (!sender) {
      return { ok: false, code: 'sender_not_found', error: 'Ton numéro WhatsApp n’est lié à aucun compte sur Lower Tower.' };
    }
    if (sender.status && sender.status !== 'active') {
      return { ok: false, code: 'suspended', error: 'Ton compte Lower Tower est actuellement suspendu.' };
    }

    const recipient = await this.resolvePlayer(recipientQuery);
    if (!recipient) {
      return { ok: false, code: 'dest_not_found', error: `Destinataire "${recipientQuery}" introuvable sur Lower Tower.` };
    }
    if (recipient.status && recipient.status !== 'active') {
      return { ok: false, code: 'dest_suspended', error: `Le compte de @${recipient.pseudo} est suspendu.` };
    }
    if (sender.id === recipient.id) {
      return { ok: false, code: 'self_transfer', error: 'Impossible de t’envoyer de l’argent à toi-même.' };
    }

    // 1) Si le joueur a lié sa session site (!connexion), on appelle directement send_deposit()
    const playerClient = await this._getPlayerClient(senderPhone);
    if (playerClient) {
      const idempotencyKey = crypto.randomUUID();
      const txId = await this._rpc(playerClient.sb, 'send_deposit', {
        _recipient_id: recipient.id,
        _currency: cur,
        _amount: cleanAmount,
        _idempotency_key: idempotencyKey,
      });
      const [newSender, newRecipient] = await Promise.all([
        this.resolvePlayer(sender.id),
        this.resolvePlayer(recipient.id),
      ]);
      return {
        ok: true,
        mode: 'native_send_deposit',
        transactionId: txId,
        currency: cur,
        amount: cleanAmount,
        from: newSender || sender,
        to: newRecipient || recipient,
      };
    }

    // 2) Sinon, transfert assisté sécurisé via admin_adjust_balance (si activé)
    if (!this.allowAssistedTransfer || !this.hasAdminSession) {
      return {
        ok: false,
        code: 'auth_required',
        error: 'Lie ton compte du site en message privé avec `!connexion <mot_de_passe>` pour effectuer un dépôt.',
      };
    }

    // Vérifie que l'expéditeur n'est pas bloqué par une union en cours de dissociation
    if (sender.union_id) {
      const dissolving = await this._execAdminRpc(null, 'admin_list_unions', { _status: 'dissolving' });
      if ((dissolving || []).some((u) => u.id === sender.union_id)) {
        return { ok: false, code: 'union_frozen', error: 'Compte commun gelé pendant une dissociation en cours.' };
      }
    }

    const currentBalance = cur === 'GEM' ? Number(sender.gem || 0) : Number(sender.ac || 0);
    if (currentBalance < cleanAmount) {
      return {
        ok: false,
        code: 'insufficient',
        error: `Solde insuffisant (${fmtAmount(currentBalance, cur)} disponible pour ${fmtAmount(cleanAmount, cur)} demandé).`,
        balance: currentBalance,
      };
    }

    const debitReason = `Dépôt WhatsApp vers @${recipient.pseudo}`;
    const creditReason = `Dépôt WhatsApp reçu de @${sender.pseudo}`;

    await this._execAdminRpc(null, 'admin_adjust_balance', {
      _user_id: sender.id,
      _currency: cur,
      _amount: cleanAmount,
      _direction: 'debit',
      _reason: debitReason,
      _confirm: true,
    });

    try {
      await this._execAdminRpc(null, 'admin_adjust_balance', {
        _user_id: recipient.id,
        _currency: cur,
        _amount: cleanAmount,
        _direction: 'credit',
        _reason: creditReason,
        _confirm: true,
      });
    } catch (creditErr) {
      // Compensation immédiate pour éviter toute perte de fonds
      await this._execAdminRpc(null, 'admin_adjust_balance', {
        _user_id: sender.id,
        _currency: cur,
        _amount: cleanAmount,
        _direction: 'credit',
        _reason: `Annulation technique dépôt vers @${recipient.pseudo}`,
        _confirm: true,
      }).catch((e) => log.error(`Échec compensation transfert: ${e.message}`));
      throw creditErr;
    }

    const [newSender, newRecipient] = await Promise.all([
      this.resolvePlayer(sender.id),
      this.resolvePlayer(recipient.id),
    ]);

    return {
      ok: true,
      mode: 'assisted_transfer',
      currency: cur,
      amount: cleanAmount,
      from: newSender || sender,
      to: newRecipient || recipient,
    };
  }

  async createPlayerAccount({ nom, pseudo, playerClass, phone, password = '', initialAc = 0, initialGem = 0 }) {
    if (!this.isConfigured) throw new Error('Base Lower Tower non configurée.');
    const normPhone = normalizePhone(phone);
    if (!normPhone) return { ok: false, code: 'invalid_phone', error: 'Numéro de téléphone invalide.' };

    const cleanPseudo = String(pseudo || '').trim();
    if (!/^[A-Za-z0-9_.-]{3,20}$/.test(cleanPseudo)) {
      return { ok: false, code: 'invalid_pseudo', error: 'Pseudo invalide (3-20 caractères alphanumériques, _ . -).' };
    }
    const normClass = normalizePlayerClass(playerClass);
    if (!normClass) {
      return { ok: false, code: 'invalid_class', error: `Classe invalide. Choix : ${PLAYER_CLASSES.join(', ')}.` };
    }

    const signupSb = this.clientFactory(this.supabaseUrl, this.supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const available = await this._rpc(signupSb, 'pseudo_available', { _pseudo: cleanPseudo });
    if (!available) {
      return { ok: false, code: 'pseudo_taken', error: `Le pseudo @${cleanPseudo} est déjà pris.` };
    }

    const generatedPassword = password && String(password).length >= 8
      ? String(password)
      : `LT-${crypto.randomBytes(6).toString('base64url')}9`;

    const { data, error } = await signupSb.auth.signUp({
      email: phoneToAuthEmail(normPhone),
      password: generatedPassword,
      options: {
        data: {
          display_name: String(nom || cleanPseudo).trim().slice(0, 50),
          pseudo: cleanPseudo,
          class: normClass,
        },
      },
    });
    if (error) {
      return { ok: false, code: 'signup_failed', error: error.message };
    }

    const userId = data?.user?.id;
    let player = userId && this.hasAdminSession ? await this.resolvePlayer(userId) : null;

    if (player && this.hasAdminSession) {
      const targetAc = Math.max(0, Math.trunc(Number(initialAc) || 0));
      const targetGem = Math.max(0, Math.trunc(Number(initialGem) || 0));
      const diffAc = targetAc - Number(player.ac || 0);
      const diffGem = targetGem - Number(player.gem || 0);
      if (diffAc !== 0) {
        await this.adjustBalance({
          targetQuery: player.id,
          currency: 'AC',
          delta: diffAc,
          reason: 'Solde initial fixé lors de la création via Anby',
        });
      }
      if (diffGem !== 0) {
        await this.adjustBalance({
          targetQuery: player.id,
          currency: 'GEM',
          delta: diffGem,
          reason: 'Gems initiaux fixés lors de la création via Anby',
        });
      }
      player = await this.resolvePlayer(player.id);
    }

    return {
      ok: true,
      userId,
      phone: normPhone,
      pseudo: cleanPseudo,
      displayName: String(nom || cleanPseudo).trim(),
      class: normClass,
      temporaryPassword: password ? null : generatedPassword,
      player,
    };
  }

  async setAccountStatus({ actorPhone = null, targetQuery, status, reason = '' }) {
    if (!['active', 'suspended'].includes(status)) {
      return { ok: false, error: 'Statut invalide (active ou suspended).' };
    }
    const player = await this.resolvePlayer(targetQuery);
    if (!player) return { ok: false, code: 'not_found', error: `Joueur "${targetQuery}" introuvable.` };

    await this._execAdminRpc(actorPhone, 'admin_set_account_status', {
      _user_id: player.id,
      _status: status,
      _reason: String(reason || '').trim() || `Compte ${status === 'suspended' ? 'suspendu' : 'réactivé'} via Anby`,
    });
    return { ok: true, player, status };
  }

  async updatePlayer({ actorPhone = null, targetQuery, displayName = null, pseudo = null, playerClass = null, level = null, reason = '' }) {
    const player = await this.resolvePlayer(targetQuery);
    if (!player) return { ok: false, code: 'not_found', error: `Joueur "${targetQuery}" introuvable.` };

    const normClass = playerClass ? normalizePlayerClass(playerClass) : null;
    if (playerClass && !normClass) {
      return { ok: false, error: `Classe invalide. Choix : ${PLAYER_CLASSES.join(', ')}.` };
    }

    await this._execAdminRpc(actorPhone, 'admin_update_player', {
      _user_id: player.id,
      _display_name: displayName && displayName !== player.display_name ? String(displayName).trim() : null,
      _pseudo: pseudo && pseudo !== player.pseudo ? String(pseudo).trim().replace(/^@/, '') : null,
      _class: normClass && normClass !== player.class ? normClass : null,
      _level: level !== null && level !== undefined && Number(level) !== player.level ? Math.trunc(Number(level)) : null,
      _reason: String(reason || '').trim() || 'Mise à jour profil via Anby',
    });

    const updated = await this.resolvePlayer(player.id);
    return { ok: true, player: updated || player };
  }

  async getPlayerSheet(targetQuery) {
    const player = await this.resolvePlayer(targetQuery);
    if (!player) return { ok: false, code: 'not_found', error: `Joueur "${targetQuery}" introuvable.` };
    const sb = this.defaultAdmin?.sb || this.anonSb;
    const rows = await this._rpc(sb, 'get_sheet', { _user_id: player.id });
    const sheet = Array.isArray(rows) ? rows[0] : rows;
    return { ok: true, player, sheet: sheet || null };
  }

  async setPlayerSheet({ actorPhone = null, targetQuery, rawText, reason = '' }) {
    const player = await this.resolvePlayer(targetQuery);
    if (!player) return { ok: false, code: 'not_found', error: `Joueur "${targetQuery}" introuvable.` };
    await this._execAdminRpc(actorPhone, 'admin_set_sheet', {
      _user_id: player.id,
      _raw_text: String(rawText || ''),
      _reason: String(reason || '').trim() || 'Mise à jour fiche via Anby',
    });
    return { ok: true, player };
  }

  async getPlayerHistory({ targetQuery, senderPhone = null, limit = 10 }) {
    const cleanLimit = Math.min(Math.max(Number(limit) || 10, 1), 30);

    if (this.hasAdminSession) {
      const player = await this.resolvePlayer(targetQuery || senderPhone);
      if (!player) return { ok: false, code: 'not_found', error: 'Joueur introuvable.' };
      const rows = await this._execAdminRpc(null, 'admin_player_ledger', {
        _user_id: player.id,
        _before: null,
        _limit: cleanLimit,
      });
      return { ok: true, player, entries: rows || [] };
    }

    const playerClient = senderPhone ? await this._getPlayerClient(senderPhone) : null;
    if (!playerClient) {
      return { ok: false, error: 'Historique indisponible sans connexion site (`!connexion <mdp>`).' };
    }
    const rows = await this._rpc(playerClient.sb, 'my_history', { _limit: cleanLimit });
    return {
      ok: true,
      player: { id: playerClient.userId, pseudo: playerClient.pseudo, display_name: playerClient.displayName },
      entries: rows || [],
    };
  }

  async getBankStats() {
    const stats = await this._execAdminRpc(null, 'admin_stats');
    return { ok: true, stats };
  }

  async getRecentTransactions(limit = 10) {
    const rows = await this._execAdminRpc(null, 'admin_recent_transactions', {
      _limit: Math.min(Math.max(Number(limit) || 10, 1), 30),
    });
    return { ok: true, transactions: rows || [] };
  }

  // ---------- Prêts (Ask Loan & P2P) ----------

  async listLoans({ status = 'pending', kind = null } = {}) {
    const args = {};
    if (status) args._status = status;
    if (kind) args._kind = kind;
    const rows = await this._execAdminRpc(null, 'admin_list_loans', args);
    return { ok: true, loans: rows || [] };
  }

  async approveBankLoan({ actorPhone = null, loanId, approve = true }) {
    const res = await this._execAdminRpc(actorPhone, 'approve_bank_loan', {
      _loan_id: loanId,
      _approve: Boolean(approve),
    });
    return { ok: true, status: res, loanId, approve: Boolean(approve) };
  }

  async adjustLoan({ actorPhone = null, loanId, newRemaining, reason = '' }) {
    await this._execAdminRpc(actorPhone, 'admin_adjust_loan', {
      _loan_id: loanId,
      _new_remaining: Math.max(0, Math.trunc(Number(newRemaining) || 0)),
      _reason: String(reason || '').trim() || 'Correction prêt via Anby',
      _confirm: true,
    });
    return { ok: true, loanId, newRemaining };
  }

  async getMyLoans(senderPhone) {
    const pc = await this._getPlayerClient(senderPhone);
    if (!pc) {
      return { ok: false, code: 'auth_required', error: 'Lie ton compte en DM avec `!connexion <mot_de_passe>` pour voir tes prêts.' };
    }
    const rows = await this._rpc(pc.sb, 'my_loans');
    return { ok: true, loans: rows || [] };
  }

  async requestBankLoan(senderPhone, { currency = 'AC', amount, dueAtIso }) {
    const cur = normalizeCurrency(currency);
    if (!cur) return { ok: false, error: 'Monnaie invalide (AC ou GEM).' };
    const pc = await this._getPlayerClient(senderPhone);
    if (!pc) {
      return { ok: false, code: 'auth_required', error: 'Lie ton compte en DM avec `!connexion <mot_de_passe>` pour demander un Ask Loan.' };
    }
    const loanId = await this._rpc(pc.sb, 'request_bank_loan', {
      _currency: cur,
      _amount: Math.trunc(Number(amount)),
      _due_at: dueAtIso,
    });
    return { ok: true, loanId, currency: cur, amount: Math.trunc(Number(amount)), dueAt: dueAtIso };
  }

  async repayLoan(senderPhone, { loanId, amount }) {
    const pc = await this._getPlayerClient(senderPhone);
    if (!pc) {
      return { ok: false, code: 'auth_required', error: 'Lie ton compte en DM avec `!connexion <mot_de_passe>` pour rembourser un prêt.' };
    }
    const remaining = await this._rpc(pc.sb, 'repay_loan', {
      _loan_id: loanId,
      _amount: Math.trunc(Number(amount)),
    });
    return { ok: true, loanId, remaining };
  }

  // ---------- Unions ----------

  async listUnions(status = 'active') {
    const rows = await this._execAdminRpc(null, 'admin_list_unions', status ? { _status: status } : {});
    return { ok: true, unions: rows || [] };
  }

  async forceDissolveUnion({ actorPhone = null, unionId, reason = '' }) {
    await this._execAdminRpc(actorPhone, 'admin_force_dissolve', {
      _union_id: unionId,
      _reason: String(reason || '').trim() || 'Dissolution via Anby',
      _confirm: true,
    });
    return { ok: true, unionId };
  }

  formatHistoryLines(entries) {
    if (!entries?.length) return 'Aucune opération enregistrée.';
    return entries
      .map((r) => {
        const label = TYPE_LABELS[r.type] || r.type;
        const sign = r.delta > 0 ? '+' : '';
        const scope = r.scope === 'union' ? ' (compte commun)' : '';
        return `• ${fmtDateTimeFr(r.created_at)} · ${label} · ${sign}${fmtAmount(r.delta, r.currency)} → ${fmtAmount(r.balance_after, r.currency)}${scope}${r.reason ? ` _(${r.reason})_` : ''}`;
      })
      .join('\n');
  }
}
