import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/db/memory.js';
import { AdaptiveLearner } from '../src/ai/learner.js';

test('MemoryStore persiste messages, relations/affinité, tâches et sessions Lower Tower', () => {
  const mem = new MemoryStore(':memory:');
  try {
    mem.saveMessage({ chatId: 'g1@g.us', senderId: 'u1@s.whatsapp.net', senderName: 'Ken', role: 'user', content: 'yo anby' });
    mem.saveMessage({ chatId: 'g1@g.us', senderId: 'anby-bot', senderName: 'Anby', role: 'model', content: 'eh bah' });
    const recent = mem.getRecentMessages('g1@g.us', 10);
    assert.equal(recent.length, 2);

    const rel1 = mem.updateUserRelation('237699000111', {
      displayName: 'Ken',
      affinityDelta: 2,
      memoryNote: 'aime les burgers',
    });
    assert.equal(rel1.affinity, 52);
    assert.deepEqual(rel1.notes, ['aime les burgers']);

    mem.upsertGlossaryTerm('g1@g.us', { term: 'lep', meaning: 'laisse tomber', language: 'argot' });
    assert.equal(mem.getGlossary('g1@g.us', 5)[0].term, 'lep');

    const task = mem.createTask({
      chatId: 'g1@g.us',
      ownerId: 'u1@s.whatsapp.net',
      ownerName: 'Ken',
      title: 'Vérifier les comptes',
      dueAt: Date.now() - 1000,
    });
    assert.equal(mem.getDueTasks(Date.now()).length, 1);
    mem.markTaskReminded(task.id);
    assert.equal(mem.getDueTasks(Date.now()).length, 0);

    mem.saveLowerTowerSession({
      phone: '237699000111',
      userId: 'uuid-123',
      pseudo: 'Ken',
      displayName: 'Ken',
      accessToken: 'tok-a',
      refreshToken: 'tok-r',
    });
    const sess = mem.getLowerTowerSession('237699000111');
    assert.equal(sess.pseudo, 'Ken');
    assert.equal(mem.deleteLowerTowerSession('237699000111'), true);
  } finally {
    mem.close();
  }
});

test('AdaptiveLearner applique le payload JSON en mémoire locale', () => {
  const mem = new MemoryStore(':memory:');
  try {
    const learner = new AdaptiveLearner({ memory: mem, gemini: {} });
    const msgs = [{ role: 'user', sender_id: '237600000001@s.whatsapp.net', sender_name: 'Alya' }];
    learner.applyLearningPayload('g2@g.us', msgs, {
      dominant_lang: 'français + camfranglais',
      group_summary: 'Discussion guilde Lower Tower',
      social_norms: 'Ton taquin entre amis',
      critical_notes: 'Les montants cités pour blaguer ne sont pas réels',
      glossary: [{ term: 'ndem', meaning: 'galérer / échouer', language: 'camfranglais' }],
      users: [{ name: 'Alya', preferred_lang: 'français', fact: 'classe Silent' }],
    });

    const ctx = mem.getGroupContext('g2@g.us');
    assert.equal(ctx.dominant_lang, 'français + camfranglais');
    assert.equal(mem.getGlossary('g2@g.us')[0].term, 'ndem');
    assert.equal(mem.getUserProfiles('g2@g.us')[0].facts, 'classe Silent');
  } finally {
    mem.close();
  }
});
