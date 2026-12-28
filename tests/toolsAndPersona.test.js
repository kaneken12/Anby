import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMath, computeDerivative } from '../src/tools/math.js';
import { parseDueDate } from '../src/tools/tasks.js';
import { analyzeCsvText, buildDocumentAttachment } from '../src/tools/office.js';
import { evaluateTrigger } from '../src/bot/triggers.js';
import { evaluateGroupPermissions, groupActions, mapTargetsToParticipantIds } from '../src/tools/groupAdmin.js';
import { buildToolDeclarations } from '../src/tools/declarations.js';
import { buildAnbySystemPrompt, REFUSAL_NO_MANA, REFUSAL_NOT_ADMIN } from '../src/persona/anby.js';
import { createBotOutgoingTracker, extractAnbyReply } from '../src/bot/handler.js';
import { MemoryStore } from '../src/db/memory.js';
import { normalizePhone } from '../src/utils/jid.js';
import { formatWhatsAppBold } from '../src/utils/json.js';

test('Maths, Bureautique et Dates FR fonctionnent correctement', () => {
  assert.equal(evaluateMath('15% de 200').result, '30');
  assert.equal(computeDerivative('x^3 + 2*x', 'x').ok, true);

  const doc = buildDocumentAttachment({ fileName: 'test', format: 'csv', content: 'A;B\n1;2' });
  assert.equal(doc.fileName, 'test.csv');
  assert.equal(doc.buffer.toString('utf8').startsWith('\uFEFF'), true);

  const csv = analyzeCsvText('Nom;Montant\nA;100\nB;200');
  assert.equal(csv.ok, true);
  assert.equal(csv.numericColumns.Montant.sum, 300);

  const now = Date.UTC(2026, 11, 27, 10, 0, 0);
  assert.equal(parseDueDate('dans 2h', now), now + 7_200_000);
});

test('formatWhatsAppBold met chaque ligne non vide en gras WhatsApp proprement', () => {
  assert.equal(formatWhatsAppBold('Eh bah... ok'), '*Eh bah... ok*');
  assert.equal(
    formatWhatsAppBold('Ligne 1 *mot*\n\n  Ligne 2'),
    '*Ligne 1 mot*\n\n  *Ligne 2*'
  );
});

test('Triggers gèrent le propre numéro connecté (fromMe) sans boucle ni spam', () => {
  const botIds = new Set(['237692798136@s.whatsapp.net']);

  // Self-chat (Note to self)
  const selfChat = evaluateTrigger({
    remoteJid: '237692798136@s.whatsapp.net',
    parsed: { text: 'rappelle-moi dans 10 min de manger', mentionedJids: [] },
    botIds,
    isFromMe: true,
    respondToSelf: true,
    isHostOwner: true,
  });
  assert.equal(selfChat.shouldRespond, true);
  assert.equal(selfChat.reason, 'self_chat');

  // Message normal envoyé par le proprio dans un groupe (ne doit PAS déclencher Anby)
  const normalGroupMsg = evaluateTrigger({
    remoteJid: '12345@g.us',
    parsed: { text: 'salut tout le monde', mentionedJids: [] },
    botIds,
    isFromMe: true,
    respondToSelf: true,
    isHostOwner: true,
  });
  assert.equal(normalGroupMsg.shouldRespond, false);

  // Commande ou interpellation par le proprio en groupe
  const addressedGroupMsg = evaluateTrigger({
    remoteJid: '12345@g.us',
    parsed: { text: 'anby ferme le groupe', mentionedJids: [] },
    botIds,
    triggerNames: ['anby'],
    isFromMe: true,
    respondToSelf: true,
    isHostOwner: true,
  });
  assert.equal(addressedGroupMsg.shouldRespond, true);

  // Anti-boucle via tracker
  const mem = new MemoryStore(':memory:');
  try {
    const tracker = createBotOutgoingTracker(mem);
    tracker.record({ key: { id: 'MSG_BOT_1' } }, '12345@g.us', '*Eh bah... ok*');
    assert.equal(tracker.hasMessageId('MSG_BOT_1'), true);
    assert.equal(tracker.isEcho({ key: { id: 'MSG_BOT_1', remoteJid: '12345@g.us', fromMe: true } }, { text: '*Eh bah... ok*', media: {} }), true);
    assert.equal(tracker.isEcho({ key: { id: 'MSG_HUMAN_2', remoteJid: '12345@g.us', fromMe: true } }, { text: 'anby ferme le groupe', media: {} }), false);
  } finally {
    mem.close();
  }
});

test('Gestion de groupe, déclarations outils et personnalité Anby intacte', async () => {
  const perms = evaluateGroupPermissions(
    {
      participants: [
        { id: '237692798136@s.whatsapp.net', admin: null },
        { id: '111222333@lid', phoneNumber: '237655443322@s.whatsapp.net', admin: null },
        { id: '237600000000@s.whatsapp.net', admin: 'admin' },
      ],
    },
    '237692798136@s.whatsapp.net',
    { id: '237600000000@s.whatsapp.net' },
    ['237692798136'],
    '237692798136'
  );
  assert.equal(perms.isMother, true);
  assert.equal(perms.isOwner, true);
  assert.equal(perms.botIsAdmin, true);

  const mapped = mapTargetsToParticipantIds(['237655443322@s.whatsapp.net'], perms.participants);
  assert.deepEqual(mapped, ['111222333@lid']);

  const joined = [];
  const resJoin = await groupActions.joinGroup({
    sock: { groupAcceptInvite: async (code) => { joined.push(code); return 'g99@g.us'; } },
    perms,
    link: 'https://chat.whatsapp.com/AbC123XyZ?mode=r_c',
  });
  assert.equal(resJoin.ok, true);
  assert.deepEqual(joined, ['AbC123XyZ']);

  const decls = buildToolDeclarations({ isGroup: true, hasImageForProfile: false, hasLowerTower: true })[0].functionDeclarations;
  const names = new Set(decls.map((d) => d.name));
  for (const required of [
    'task_create', 'task_list', 'task_complete', 'task_delete',
    'group_add_member', 'group_remove_member', 'group_set_open_state',
    'group_update_picture', 'group_update_description', 'group_tag_all',
    'group_delete_message', 'group_create', 'group_join',
  ]) {
    assert.equal(names.has(required), true, `Outil manquant: ${required}`);
  }

  const sys = buildAnbySystemPrompt({ motherNumber: '237692798136', senderName: 'Ken', role: 'ta mère (Maman/Boss)' });
  assert.equal(sys.includes('Tu es Anby, une ado sur WhatsApp'), true);
  assert.equal(sys.includes(REFUSAL_NO_MANA), true);
  assert.equal(sys.includes(REFUSAL_NOT_ADMIN), true);

  const parsed = extractAnbyReply('```json\n{"reply":"Eh bah... c est fait","mood":"contente","affinity_delta":1,"memory_note":null}\n```');
  assert.equal(parsed.reply, 'Eh bah... c est fait');
  assert.equal(parsed.mood, 'contente');

  assert.equal(normalizePhone('692798136'), '237692798136');
  assert.equal(normalizePhone('+33 6 12 34 56 78'), '33612345678');
});
