import { Type } from '@google/genai';
import { computeDerivative, computeStatistics, convertUnits, evaluateMath } from './math.js';
import { groupActions, resolveTargetJids } from './groupAdmin.js';
import { analyzeCsvText, buildDocumentAttachment } from './office.js';
import { formatTaskList, normalizePriority, parseDueDate } from './tasks.js';
import { ANBY_MOODS, REFUSAL_NO_MANA, REFUSAL_NOT_ADMIN } from '../persona/anby.js';
import { fmtAmount, fmtDateTimeFr, formatBankAccountSheet } from '../lowerTower/client.js';
import { resolveJidToPhone } from '../utils/jid.js';
import { digits } from '../utils/json.js';

/**
 * Déclarations d'outils (Function Calling) fournies à Gemini pour Anby :
 * - Lower Tower Bank & Comptes (Supabase)
 * - Mathématiques
 * - Bureautique
 * - Tâches & Rappels persistants
 * - Apprentissage adaptatif
 * - Gestion de groupe WhatsApp
 */
export function buildToolDeclarations({
  isGroup = false,
  hasImageForProfile = false,
  hasLowerTower = true,
} = {}) {
  const decls = [
    // ---- Mathématiques ----
    {
      name: 'calculate_math',
      description:
        'Évalue avec exactitude une expression mathématique (arithmétique, pourcentages, puissances, racines, trigo, matrices). Utilise TOUJOURS cet outil pour tout calcul.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          expression: {
            type: Type.STRING,
            description: 'Expression mathématique à évaluer, ex: "(15/100)*84500", "sqrt(144) + 5^3".',
          },
        },
        required: ['expression'],
      },
    },
    {
      name: 'convert_units',
      description: 'Convertit une quantité d’une unité vers une autre (distance, vitesse, masse, température, temps, volume).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          value: { type: Type.NUMBER, description: 'Valeur numérique à convertir.' },
          fromUnit: { type: Type.STRING, description: 'Unité source.' },
          toUnit: { type: Type.STRING, description: 'Unité cible.' },
        },
        required: ['value', 'fromUnit', 'toUnit'],
      },
    },
    {
      name: 'analyze_derivative',
      description: 'Calcule la dérivée symbolique d’une fonction par rapport à une variable.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          expression: { type: Type.STRING, description: 'Expression algébrique.' },
          variable: { type: Type.STRING, description: 'Variable (par défaut "x").' },
        },
        required: ['expression'],
      },
    },
    {
      name: 'solve_statistics',
      description: 'Calcule somme, moyenne, médiane, min, max, écart-type et variance d’une liste de nombres.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          values: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description: 'Liste des nombres.',
          },
        },
        required: ['values'],
      },
    },

    // ---- Bureautique ----
    {
      name: 'create_document_file',
      description:
        'Génère et envoie un fichier bureautique en pièce jointe WhatsApp (.csv compatible Excel avec ";", .md ou .txt).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileName: { type: Type.STRING, description: 'Nom du fichier sans extension.' },
          format: { type: Type.STRING, description: '"csv", "md" ou "txt".' },
          content: { type: Type.STRING, description: 'Contenu complet du document.' },
          caption: { type: Type.STRING, description: 'Légende optionnelle.' },
        },
        required: ['fileName', 'format', 'content'],
      },
    },
    {
      name: 'analyze_csv_data',
      description: 'Analyse statistique déterministe d’un tableau CSV/TSV.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          csvText: { type: Type.STRING, description: 'Contenu CSV ou TSV.' },
        },
        required: ['csvText'],
      },
    },

    // ---- Tâches & Rappels persistants ----
    {
      name: 'task_create',
      description:
        'Mémorise une tâche ou un rappel dans la base SQLite locale. Si une échéance est précisée, un rappel WhatsApp sera envoyé automatiquement à l’heure dite.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: 'Intitulé clair de la tâche.' },
          notes: { type: Type.STRING, description: 'Détails optionnels.' },
          dueDate: {
            type: Type.STRING,
            description: 'Échéance (ISO ou français: "dans 2h", "demain 9h", "25/12/2026 14h30").',
          },
          priority: { type: Type.STRING, description: '"basse", "normale", "haute" ou "urgente".' },
          category: { type: Type.STRING, description: 'Catégorie courte.' },
        },
        required: ['title'],
      },
    },
    {
      name: 'task_list',
      description: 'Liste les tâches mémorisées dans cette discussion.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          status: { type: Type.STRING, description: '"pending", "done" ou "all".' },
          category: { type: Type.STRING, description: 'Filtre catégorie.' },
          onlyMine: { type: Type.BOOLEAN, description: 'Si true, uniquement celles de l’interlocuteur.' },
        },
      },
    },
    {
      name: 'task_complete',
      description: 'Marque une tâche mémorisée comme terminée.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          taskId: { type: Type.NUMBER, description: 'ID de la tâche.' },
          titleQuery: { type: Type.STRING, description: 'Extrait du titre.' },
        },
      },
    },
    {
      name: 'task_delete',
      description: 'Supprime une tâche mémorisée par son ID.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          taskId: { type: Type.NUMBER, description: 'ID de la tâche.' },
        },
        required: ['taskId'],
      },
    },

    // ---- Apprentissage ----
    {
      name: 'save_learned_knowledge',
      description:
        'Enregistre immédiatement un nouveau mot d’argot, une expression dans une langue, une règle sociale, une note critique ou un fait utile sur un membre.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            description: '"glossary", "user_fact", "group_rule", "social_norm" ou "critical_note".',
          },
          term: { type: Type.STRING, description: 'Mot/expression (si category="glossary").' },
          meaning: { type: Type.STRING, description: 'Signification, fait ou règle.' },
          language: { type: Type.STRING, description: 'Langue/argot éventuel.' },
        },
        required: ['category', 'meaning'],
      },
    },
  ];

  if (hasLowerTower) {
    decls.push(
      {
        name: 'lt_show_wallet',
        description:
          'Affiche la fiche Wallet (solde AC et Gems en direct depuis lower-tower-site) d’un joueur. Omets "target" pour afficher la fiche de la personne qui parle.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            target: {
              type: Type.STRING,
              description: 'Pseudo, nom ou numéro du joueur (optionnel, défaut: interlocuteur actuel).',
            },
          },
        },
      },
      {
        name: 'lt_list_bank_accounts',
        description:
          'Affiche le classement / mise à jour générale des comptes Bank of Ganimede depuis lower-tower-site.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            filter: { type: Type.STRING, description: '"all" (défaut), "player" ou "union".' },
            sendFullSheets: {
              type: Type.BOOLEAN,
              description: 'Si true, envoie les fiches complètes (utile quand un owner demande une mise à jour générale).',
            },
          },
        },
      },
      {
        name: 'lt_adjust_balance',
        description:
          'Crédite (delta positif) ou débite (delta négatif) des Abyss Coins (AC) ou des Gems (GEM) sur le compte bancaire d’un joueur directement sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            target: { type: Type.STRING, description: 'Numéro WhatsApp, pseudo ou nom du joueur.' },
            acDelta: { type: Type.NUMBER, description: 'Variation entière d’Abyss Coins (positif = crédit, négatif = débit).' },
            gemDelta: { type: Type.NUMBER, description: 'Variation entière de Gems (positif = crédit, négatif = débit).' },
            reason: { type: Type.STRING, description: 'Motif inscrit dans le journal d’audit du site.' },
          },
          required: ['target'],
        },
      },
      {
        name: 'lt_transfer_funds',
        description:
          'Effectue un dépôt / transfert depuis le compte de la personne qui parle vers un autre joueur sur lower-tower-site.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            recipient: { type: Type.STRING, description: 'Numéro WhatsApp, @pseudo ou nom du destinataire.' },
            ac: { type: Type.NUMBER, description: 'Montant entier d’Abyss Coins à envoyer.' },
            gem: { type: Type.NUMBER, description: 'Montant entier de Gems à envoyer.' },
          },
          required: ['recipient'],
        },
      },
      {
        name: 'lt_create_player_account',
        description: 'Crée un nouveau compte joueur directement sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            nom: { type: Type.STRING, description: 'Nom du joueur.' },
            pseudo: { type: Type.STRING, description: 'Pseudo unique (3-20 car).' },
            classe: { type: Type.STRING, description: 'Classe : Swimer, Silent, Dante, Stamer ou Bolter.' },
            phone: { type: Type.STRING, description: 'Numéro WhatsApp avec indicatif (ex: 2376XXXXXXXX).' },
            ac: { type: Type.NUMBER, description: 'Solde initial en AC (optionnel).' },
            gem: { type: Type.NUMBER, description: 'Solde initial en Gems (optionnel).' },
          },
          required: ['nom', 'pseudo', 'classe', 'phone'],
        },
      },
      {
        name: 'lt_update_player',
        description: 'Modifie le nom, pseudo, classe ou niveau d’un joueur sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            target: { type: Type.STRING, description: 'Numéro, pseudo ou nom actuel.' },
            displayName: { type: Type.STRING, description: 'Nouveau nom (optionnel).' },
            pseudo: { type: Type.STRING, description: 'Nouveau pseudo (optionnel).' },
            playerClass: { type: Type.STRING, description: 'Nouvelle classe (Swimer/Silent/Dante/Stamer/Bolter).' },
            level: { type: Type.NUMBER, description: 'Nouveau niveau (1..9999).' },
            reason: { type: Type.STRING, description: 'Motif.' },
          },
          required: ['target'],
        },
      },
      {
        name: 'lt_set_account_status',
        description: 'Suspend ou réactive un compte joueur sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            target: { type: Type.STRING, description: 'Numéro, pseudo ou nom du joueur.' },
            status: { type: Type.STRING, description: '"suspended" ou "active".' },
            reason: { type: Type.STRING, description: 'Motif.' },
          },
          required: ['target', 'status'],
        },
      },
      {
        name: 'lt_get_sheet',
        description: 'Lit la fiche RPG officielle d’un joueur sur lower-tower-site.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            target: { type: Type.STRING, description: 'Numéro, pseudo ou nom du joueur (défaut: interlocuteur).' },
          },
        },
      },
      {
        name: 'lt_set_sheet',
        description: 'Met à jour le texte brut de la fiche d’un joueur sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            target: { type: Type.STRING, description: 'Numéro, pseudo ou nom du joueur.' },
            rawText: { type: Type.STRING, description: 'Nouveau contenu de la fiche.' },
            reason: { type: Type.STRING, description: 'Motif.' },
          },
          required: ['target', 'rawText'],
        },
      },
      {
        name: 'lt_player_history',
        description: 'Consulte les dernières opérations bancaires (ledger) d’un joueur sur lower-tower-site.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            target: { type: Type.STRING, description: 'Numéro, pseudo ou nom (défaut: interlocuteur).' },
            limit: { type: Type.NUMBER, description: 'Nombre d’opérations (défaut 10).' },
          },
        },
      },
      {
        name: 'lt_bank_stats',
        description: 'Retourne les statistiques globales de la banque Lower Tower (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {},
        },
      },
      {
        name: 'lt_list_loans',
        description: 'Liste les demandes Ask Loan ou prêts actifs/en retard sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            status: { type: Type.STRING, description: '"pending", "active", "repaid", "declined" ou "cancelled".' },
            kind: { type: Type.STRING, description: '"bank" ou "p2p" (optionnel).' },
          },
        },
      },
      {
        name: 'lt_approve_bank_loan',
        description: 'Approuve ou refuse une demande de prêt bancaire Ask Loan en attente (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            loanId: { type: Type.STRING, description: 'UUID du prêt.' },
            approve: { type: Type.BOOLEAN, description: 'true pour approuver, false pour refuser.' },
          },
          required: ['loanId', 'approve'],
        },
      },
      {
        name: 'lt_adjust_loan',
        description: 'Corrige le reste dû d’un prêt actif sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            loanId: { type: Type.STRING, description: 'UUID du prêt.' },
            newRemaining: { type: Type.NUMBER, description: 'Nouveau montant restant dû (0 pour solder).' },
            reason: { type: Type.STRING, description: 'Motif détaillé (min 5 caractères).' },
          },
          required: ['loanId', 'newRemaining', 'reason'],
        },
      },
      {
        name: 'lt_my_loans',
        description: 'Consulte les prêts en cours et demandes de l’interlocuteur (nécessite !connexion en DM).',
        parameters: { type: Type.OBJECT, properties: {} },
      },
      {
        name: 'lt_request_bank_loan',
        description: 'Soumet une demande Ask Loan à la Bank of Ganimede (nécessite !connexion en DM).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            currency: { type: Type.STRING, description: '"AC" ou "GEM".' },
            amount: { type: Type.NUMBER, description: 'Montant entier demandé.' },
            dueDate: { type: Type.STRING, description: 'Date de remboursement (ex: "2026-12-31" ou "dans 7 jours").' },
          },
          required: ['currency', 'amount', 'dueDate'],
        },
      },
      {
        name: 'lt_repay_loan',
        description: 'Rembourse un prêt actif de l’interlocuteur (nécessite !connexion en DM).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            loanId: { type: Type.STRING, description: 'UUID du prêt.' },
            amount: { type: Type.NUMBER, description: 'Montant à rembourser.' },
          },
          required: ['loanId', 'amount'],
        },
      },
      {
        name: 'lt_list_unions',
        description: 'Liste les unions (mariages/associations) et comptes communs (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            status: { type: Type.STRING, description: '"active", "pending", "dissolving", "dissolved".' },
          },
        },
      },
      {
        name: 'lt_force_dissolve_union',
        description: 'Dissout administrativement une union sur lower-tower-site (OWNERS UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            unionId: { type: Type.STRING, description: 'UUID de l’union.' },
            reason: { type: Type.STRING, description: 'Motif.' },
          },
          required: ['unionId', 'reason'],
        },
      }
    );
  }

  // ---- Gestion de groupe & WhatsApp ----
  decls.push(
    {
      name: 'group_create',
      description: 'Crée un nouveau groupe WhatsApp (MÈRE/OWNERS UNIQUEMENT).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Nom du groupe.' },
          numbers: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Numéros initiaux.' },
        },
        required: ['name'],
      },
    },
    {
      name: 'group_join',
      description: 'Rejoint un groupe WhatsApp via un lien d’invitation (MÈRE/OWNERS UNIQUEMENT).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          link: { type: Type.STRING, description: 'Lien https://chat.whatsapp.com/...' },
        },
        required: ['link'],
      },
    }
  );

  if (isGroup) {
    decls.push(
      {
        name: 'group_add_member',
        description: 'Ajoute des membres au groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            phoneNumbers: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['phoneNumbers'],
        },
      },
      {
        name: 'group_remove_member',
        description: 'Retire des membres du groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            phoneNumbers: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
        },
      },
      {
        name: 'group_promote_member',
        description: 'Promeut un membre admin du groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            phoneNumbers: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
        },
      },
      {
        name: 'group_demote_member',
        description: 'Rétrograde un admin du groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            phoneNumbers: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
        },
      },
      {
        name: 'group_tag_all',
        description: 'Mentionne tous les membres du groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            note: { type: Type.STRING },
            hidden: { type: Type.BOOLEAN },
          },
        },
      },
      {
        name: 'group_set_open_state',
        description: 'Ferme ("close") ou ouvre ("open") le groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: {
            state: { type: Type.STRING, description: '"open" ou "close".' },
          },
          required: ['state'],
        },
      },
      {
        name: 'group_update_subject',
        description: 'Change le nom du groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: { subject: { type: Type.STRING } },
          required: ['subject'],
        },
      },
      {
        name: 'group_update_description',
        description: 'Change la description du groupe (ADMIN UNIQUEMENT).',
        parameters: {
          type: Type.OBJECT,
          properties: { description: { type: Type.STRING } },
          required: ['description'],
        },
      },
      {
        name: 'group_delete_message',
        description: 'Supprime le message WhatsApp auquel l’utilisateur répond (ADMIN UNIQUEMENT).',
        parameters: { type: Type.OBJECT, properties: {} },
      },
      {
        name: 'group_leave',
        description: 'Quitte le groupe WhatsApp actuel (MÈRE/OWNERS UNIQUEMENT).',
        parameters: { type: Type.OBJECT, properties: {} },
      },
      {
        name: 'group_get_info',
        description: 'Retourne les infos du groupe actuel.',
        parameters: { type: Type.OBJECT, properties: {} },
      },
      {
        name: 'group_update_picture',
        description: 'Définit l’image jointe ou citée comme photo de profil du groupe (ADMIN UNIQUEMENT).',
        parameters: { type: Type.OBJECT, properties: {} },
      }
    );
  }

  return [{ functionDeclarations: decls }];
}

/**
 * Exécute les appels d'outils demandés par Gemini.
 */
export function createToolHandler({
  sock,
  chatId,
  isGroup,
  senderId,
  senderPhone,
  senderName,
  mentionedJids,
  quotedSender,
  quotedKey,
  perms,
  groupMeta = null,
  botUser,
  memory,
  lowerTower,
  ownerNumbers = [],
  profileImageBuffer = null,
  timezone = 'Africa/Douala',
}) {
  const requireOwner = () => {
    if (!perms.isOwner && !perms.isMother) {
      return { ok: false, code: 'forbidden', error: REFUSAL_NO_MANA };
    }
    return null;
  };

  const resolveRecipientInput = async (rawRecipient) => {
    const raw = String(rawRecipient || '').trim();
    const rawDigits = digits(raw);
    // Si le modèle passe un numéro LID ou une mention, on vérifie les mentionedJids du message
    if (mentionedJids?.length) {
      for (const mj of mentionedJids) {
        const mDigits = digits(mj);
        if (!raw || raw.includes(mDigits) || rawDigits === mDigits) {
          const realPhone = await resolveJidToPhone(sock, mj, groupMeta);
          if (realPhone) return realPhone;
        }
      }
    }
    return raw;
  };

  return async (name, args = {}, sideEffects = []) => {
    switch (name) {
      // ---- Maths ----
      case 'calculate_math':
        return evaluateMath(args.expression);
      case 'convert_units':
        return convertUnits(args.value, args.fromUnit, args.toUnit);
      case 'analyze_derivative':
        return computeDerivative(args.expression, args.variable || 'x');
      case 'solve_statistics':
        return computeStatistics(args.values);

      // ---- Bureautique ----
      case 'create_document_file': {
        const doc = buildDocumentAttachment({
          fileName: args.fileName,
          format: args.format,
          content: args.content,
        });
        sideEffects.push({
          type: 'document',
          document: doc,
          caption: args.caption || doc.fileName,
        });
        return { ok: true, fileName: doc.fileName, format: doc.format, sizeBytes: doc.buffer.length, alreadyQueued: true };
      }
      case 'analyze_csv_data':
        return analyzeCsvText(args.csvText);

      // ---- Tâches & Rappels ----
      case 'task_create': {
        const dueAt = args.dueDate ? parseDueDate(args.dueDate) : null;
        const created = memory.createTask({
          chatId,
          ownerId: senderId,
          ownerName: senderName,
          title: args.title,
          notes: args.notes || '',
          priority: normalizePriority(args.priority),
          category: args.category || 'general',
          dueAt,
        });
        if (!created) return { ok: false, error: 'Titre vide.' };
        return {
          ok: true,
          task: created,
          parsedDueAt: dueAt ? new Date(dueAt).toLocaleString('fr-FR', { timeZone: timezone }) : null,
          reminderScheduled: Boolean(dueAt),
        };
      }
      case 'task_list': {
        const tasks = memory.listTasks(chatId, {
          status: args.status || 'pending',
          ownerId: args.onlyMine ? senderId : null,
          category: args.category || null,
          limit: 30,
        });
        return {
          ok: true,
          count: tasks.length,
          tasks,
          formatted: formatTaskList(tasks, { timezone, showOwner: !args.onlyMine }),
        };
      }
      case 'task_complete': {
        let updated = null;
        if (args.taskId) updated = memory.updateTaskStatus(chatId, Number(args.taskId), 'done');
        else if (args.titleQuery) updated = memory.completeTaskByTitle(chatId, args.titleQuery);
        return updated ? { ok: true, task: updated } : { ok: false, error: 'Tâche introuvable ou déjà clôturée.' };
      }
      case 'task_delete': {
        const deleted = memory.deleteTask(chatId, Number(args.taskId));
        return deleted ? { ok: true, deletedId: Number(args.taskId) } : { ok: false, error: `Aucune tâche #${args.taskId}.` };
      }

      // ---- Apprentissage ----
      case 'save_learned_knowledge': {
        if (args.category === 'glossary' && args.term) {
          memory.upsertGlossaryTerm(chatId, { term: args.term, meaning: args.meaning, language: args.language || '' });
          return { ok: true, saved: 'glossary', term: args.term };
        }
        if (args.category === 'user_fact') {
          memory.upsertUserProfile(chatId, senderId, { displayName: senderName, newFact: args.meaning });
          return { ok: true, saved: 'user_fact' };
        }
        if (args.category === 'group_rule') {
          const existing = memory.getGroupContext(chatId)?.rules || '';
          memory.updateGroupContext(chatId, { rules: existing ? `${existing} | ${args.meaning}` : args.meaning });
          return { ok: true, saved: 'group_rule' };
        }
        if (args.category === 'social_norm') {
          const existing = memory.getGroupContext(chatId)?.social_norms || '';
          memory.updateGroupContext(chatId, { social_norms: existing ? `${existing} | ${args.meaning}` : args.meaning });
          return { ok: true, saved: 'social_norm' };
        }
        if (args.category === 'critical_note') {
          const existing = memory.getGroupContext(chatId)?.critical_notes || '';
          memory.updateGroupContext(chatId, { critical_notes: existing ? `${existing} | ${args.meaning}` : args.meaning });
          return { ok: true, saved: 'critical_note' };
        }
        return { ok: false, error: 'Catégorie ou paramètre manquant.' };
      }

      // ---- Lower Tower Bank & Comptes (Supabase) ----
      case 'lt_show_wallet': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const target = args.target ? await resolveRecipientInput(args.target) : senderPhone;
        const res = await lowerTower.getWalletCard(target);
        if (!res.ok) return res;
        sideEffects.push({ type: 'extra_text', text: res.formatted });
        return {
          ok: true,
          pseudo: res.account.pseudo,
          display_name: res.account.display_name,
          class: res.account.class,
          ac: res.account.ac,
          gem: res.account.gem,
          rank: res.rank,
          sheetSentSeparately: true,
        };
      }

      case 'lt_list_bank_accounts': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const filter = (args.filter || 'all').toLowerCase();
        const accounts = await lowerTower.listBankAccounts();
        const filtered =
          filter === 'player'
            ? accounts.filter((a) => a.account_type !== 'union')
            : filter === 'union'
              ? accounts.filter((a) => a.account_type === 'union')
              : accounts;

        if (!filtered.length) return { ok: true, count: 0, message: 'Aucun compte enregistré.' };

        if (args.sendFullSheets && (perms.isOwner || perms.isMother)) {
          const slice = filtered.slice(0, 20);
          for (let i = 0; i < slice.length; i++) {
            sideEffects.push({ type: 'extra_text', text: formatBankAccountSheet(slice[i], i + 1) });
          }
          return { ok: true, count: filtered.length, sentSheets: slice.length, sheetsSentSeparately: true };
        }

        const lines = filtered.slice(0, 25).map(
          (a, i) => `#${i + 1} @${a.pseudo} (${a.display_name}) — ${fmtAmount(a.ac, 'AC')} · ${fmtAmount(a.gem, 'GEM')}${a.account_type === 'union' ? ' [Union]' : ''}`
        );
        sideEffects.push({ type: 'extra_text', text: `🏦 *Bank of Ganimede* (${filtered.length} comptes)\n${lines.join('\n')}` });
        return { ok: true, count: filtered.length, listSentSeparately: true };
      }

      case 'lt_adjust_balance': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };

        const target = await resolveRecipientInput(args.target);
        const acDelta = Math.trunc(Number(args.acDelta) || 0);
        const gemDelta = Math.trunc(Number(args.gemDelta) || 0);
        if (!target || (!acDelta && !gemDelta)) {
          return { ok: false, error: 'Cible ou montant manquant.' };
        }

        const results = [];
        let latestPlayer = null;
        if (acDelta !== 0) {
          const rAc = await lowerTower.adjustBalance({
            actorPhone: senderPhone,
            targetQuery: target,
            currency: 'AC',
            delta: acDelta,
            reason: args.reason,
          });
          if (!rAc.ok) return rAc;
          latestPlayer = rAc.player;
          results.push(`AC ${acDelta > 0 ? '+' : ''}${acDelta}`);
        }
        if (gemDelta !== 0) {
          const rGem = await lowerTower.adjustBalance({
            actorPhone: senderPhone,
            targetQuery: target,
            currency: 'GEM',
            delta: gemDelta,
            reason: args.reason,
          });
          if (!rGem.ok) return rGem;
          latestPlayer = rGem.player;
          results.push(`Gems ${gemDelta > 0 ? '+' : ''}${gemDelta}`);
        }

        return {
          ok: true,
          pseudo: latestPlayer?.pseudo,
          display_name: latestPlayer?.display_name,
          applied: results.join(', '),
          newAc: latestPlayer?.ac,
          newGem: latestPlayer?.gem,
        };
      }

      case 'lt_transfer_funds': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const recipient = await resolveRecipientInput(args.recipient);
        const ac = Math.max(0, Math.trunc(Number(args.ac) || 0));
        const gem = Math.max(0, Math.trunc(Number(args.gem) || 0));
        if (!recipient || (!ac && !gem)) {
          return { ok: false, error: 'Destinataire ou montant manquant.' };
        }

        const out = {};
        if (ac > 0) {
          const r = await lowerTower.transferFunds({ senderPhone, recipientQuery: recipient, currency: 'AC', amount: ac });
          if (!r.ok) return r;
          out.ac = r;
        }
        if (gem > 0) {
          const r = await lowerTower.transferFunds({ senderPhone, recipientQuery: recipient, currency: 'GEM', amount: gem });
          if (!r.ok) return r;
          out.gem = r;
        }
        const finalRes = out.gem || out.ac;
        return {
          ok: true,
          fromPseudo: finalRes.from?.pseudo,
          toPseudo: finalRes.to?.pseudo,
          sentAc: ac,
          sentGem: gem,
          senderNewAc: finalRes.from?.ac,
          senderNewGem: finalRes.from?.gem,
        };
      }

      case 'lt_create_player_account': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const r = await lowerTower.createPlayerAccount({
          nom: args.nom,
          pseudo: args.pseudo,
          playerClass: args.classe,
          phone: args.phone,
          initialAc: args.ac || 0,
          initialGem: args.gem || 0,
        });
        if (r.ok && r.temporaryPassword && isGroup) {
          // Ne jamais publier un mot de passe temporaire dans un groupe public
          delete r.temporaryPassword;
          r.passwordNotice = 'Mot de passe temporaire généré (envoie-lui en privé ou réinitialise depuis le site).';
        }
        return r;
      }

      case 'lt_update_player': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const target = await resolveRecipientInput(args.target);
        return await lowerTower.updatePlayer({
          actorPhone: senderPhone,
          targetQuery: target,
          displayName: args.displayName || null,
          pseudo: args.pseudo || null,
          playerClass: args.playerClass || null,
          level: args.level ?? null,
          reason: args.reason,
        });
      }

      case 'lt_set_account_status': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const target = await resolveRecipientInput(args.target);
        return await lowerTower.setAccountStatus({
          actorPhone: senderPhone,
          targetQuery: target,
          status: args.status,
          reason: args.reason,
        });
      }

      case 'lt_get_sheet': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const target = args.target ? await resolveRecipientInput(args.target) : senderPhone;
        if (args.target && !perms.isOwner && !perms.isMother) {
          const senderP = await lowerTower.resolvePlayer(senderPhone);
          const targetP = await lowerTower.resolvePlayer(target);
          if (!senderP || !targetP || senderP.id !== targetP.id) {
            return { ok: false, code: 'forbidden', error: REFUSAL_NO_MANA };
          }
        }
        const res = await lowerTower.getPlayerSheet(target);
        if (!res.ok) return res;
        if (res.sheet?.rendered_text) {
          sideEffects.push({ type: 'extra_text', text: res.sheet.rendered_text });
        }
        return { ok: true, pseudo: res.player.pseudo, hasSheet: Boolean(res.sheet?.rendered_text), sheetSentSeparately: true };
      }

      case 'lt_set_sheet': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const target = await resolveRecipientInput(args.target);
        return await lowerTower.setPlayerSheet({
          actorPhone: senderPhone,
          targetQuery: target,
          rawText: args.rawText,
          reason: args.reason,
        });
      }

      case 'lt_player_history': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const target = args.target ? await resolveRecipientInput(args.target) : senderPhone;
        if (args.target && !perms.isOwner && !perms.isMother) {
          const senderP = await lowerTower.resolvePlayer(senderPhone);
          const targetP = await lowerTower.resolvePlayer(target);
          if (!senderP || !targetP || senderP.id !== targetP.id) {
            return { ok: false, code: 'forbidden', error: REFUSAL_NO_MANA };
          }
        }
        const res = await lowerTower.getPlayerHistory({ targetQuery: target, senderPhone, limit: args.limit || 10 });
        if (!res.ok) return res;
        const text = `🧾 *Historique @${res.player.pseudo}*\n${lowerTower.formatHistoryLines(res.entries)}`;
        sideEffects.push({ type: 'extra_text', text });
        return { ok: true, count: res.entries.length, historySentSeparately: true };
      }

      case 'lt_bank_stats': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.getBankStats();
      }

      case 'lt_list_loans': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.listLoans({ status: args.status || 'pending', kind: args.kind || null });
      }

      case 'lt_approve_bank_loan': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.approveBankLoan({
          actorPhone: senderPhone,
          loanId: args.loanId,
          approve: Boolean(args.approve),
        });
      }

      case 'lt_adjust_loan': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.adjustLoan({
          actorPhone: senderPhone,
          loanId: args.loanId,
          newRemaining: args.newRemaining,
          reason: args.reason,
        });
      }

      case 'lt_my_loans': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.getMyLoans(senderPhone);
      }

      case 'lt_request_bank_loan': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        const dueMs = parseDueDate(args.dueDate);
        if (!dueMs) return { ok: false, error: 'Date de remboursement invalide.' };
        return await lowerTower.requestBankLoan(senderPhone, {
          currency: args.currency,
          amount: args.amount,
          dueAtIso: new Date(dueMs).toISOString(),
        });
      }

      case 'lt_repay_loan': {
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.repayLoan(senderPhone, { loanId: args.loanId, amount: args.amount });
      }

      case 'lt_list_unions': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.listUnions(args.status || 'active');
      }

      case 'lt_force_dissolve_union': {
        const deny = requireOwner();
        if (deny) return deny;
        if (!lowerTower) return { ok: false, error: 'Lower Tower non connecté.' };
        return await lowerTower.forceDissolveUnion({
          actorPhone: senderPhone,
          unionId: args.unionId,
          reason: args.reason,
        });
      }

      // ---- Gestion de groupe WhatsApp ----
      case 'group_create': {
        const extraPhones = [];
        for (const mj of mentionedJids || []) {
          const p = await resolveJidToPhone(sock, mj, groupMeta);
          if (p) extraPhones.push(p);
        }
        return await groupActions.createGroup({
          sock,
          perms,
          name: args.name,
          numbers: [...(args.numbers || []), ...extraPhones],
        });
      }
      case 'group_join':
        return await groupActions.joinGroup({ sock, perms, link: args.link });
      case 'group_leave':
        return await groupActions.leaveGroup({ sock, chatId, perms });
      case 'group_delete_message':
        return await groupActions.deleteMessage({ sock, chatId, perms, quotedKey });

      case 'group_add_member': {
        const extraPhones = [];
        for (const mj of mentionedJids || []) {
          const p = await resolveJidToPhone(sock, mj, groupMeta);
          if (p) extraPhones.push(p);
        }
        const targets = resolveTargetJids({ rawArgs: [...(args.phoneNumbers || []), ...extraPhones] });
        const res = await groupActions.addMembers({ sock, chatId, perms, targets });
        if (res.ok && res.mentions?.length) sideEffects.push({ type: 'mentions', jids: res.mentions });
        return res;
      }
      case 'group_remove_member': {
        const targets = resolveTargetJids({ mentionedJids, rawArgs: args.phoneNumbers || [], quotedSender });
        const res = await groupActions.removeMembers({ sock, chatId, perms, targets, botUser, ownerNumbers });
        if (res.ok && res.mentions?.length) sideEffects.push({ type: 'mentions', jids: res.mentions });
        return res;
      }
      case 'group_promote_member': {
        const targets = resolveTargetJids({ mentionedJids, rawArgs: args.phoneNumbers || [], quotedSender });
        const res = await groupActions.promoteMembers({ sock, chatId, perms, targets });
        if (res.ok && res.mentions?.length) sideEffects.push({ type: 'mentions', jids: res.mentions });
        return res;
      }
      case 'group_demote_member': {
        const targets = resolveTargetJids({ mentionedJids, rawArgs: args.phoneNumbers || [], quotedSender });
        const res = await groupActions.demoteMembers({ sock, chatId, perms, targets });
        if (res.ok && res.mentions?.length) sideEffects.push({ type: 'mentions', jids: res.mentions });
        return res;
      }
      case 'group_tag_all': {
        const res = await groupActions.tagAll({
          chatId,
          perms,
          participants: perms.participants,
          note: args.note || '',
          hidden: Boolean(args.hidden),
        });
        if (res.ok) {
          sideEffects.push({ type: 'direct_message', text: res.message, mentions: res.mentions });
          return { ok: true, taggedCount: res.mentions.length, alreadySent: true };
        }
        return res;
      }
      case 'group_set_open_state': {
        const s = String(args.state || '').toLowerCase();
        if (s === 'close') return await groupActions.closeGroup({ sock, chatId, perms });
        if (s === 'open') return await groupActions.openGroup({ sock, chatId, perms });
        return { ok: false, error: 'Paramètre state attendu: "open" ou "close".' };
      }
      case 'group_update_subject':
        return await groupActions.setGroupSubject({ sock, chatId, perms, subject: args.subject });
      case 'group_update_description':
        return await groupActions.setGroupDescription({ sock, chatId, perms, description: args.description });
      case 'group_update_picture':
        return await groupActions.setGroupPicture({ sock, chatId, perms, imageBuffer: profileImageBuffer });
      case 'group_get_info':
        return groupActions.formatGroupInfo(groupMeta);

      default:
        return { ok: false, error: `Outil inconnu : ${name}` };
    }
  };
}
