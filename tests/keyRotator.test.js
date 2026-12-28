import test from 'node:test';
import assert from 'node:assert/strict';
import { GeminiKeyRotator, buildDualGeminiPools } from '../src/gemini/keyRotator.js';
import { GeminiClient } from '../src/gemini/client.js';

test('buildDualGeminiPools répartit 10 clés en 5 chat + 5 apprentissage strictement isolés', () => {
  const keys = Array.from({ length: 10 }, (_, i) => `AIzaFakeKey_${i + 1}_123456`);
  const pools = buildDualGeminiPools({
    chatKeys: keys.slice(0, 5),
    learnKeys: keys.slice(5, 10),
  });
  assert.equal(pools.chatKeys.length, 5);
  assert.equal(pools.learnKeys.length, 5);
  assert.equal(pools.strictlySeparated, true);
  for (const ck of pools.chatKeys) {
    assert.equal(pools.learnKeys.includes(ck), false);
  }

  const autoSplit = buildDualGeminiPools({ allKeys: keys });
  assert.equal(autoSplit.chatKeys.length, 5);
  assert.equal(autoSplit.learnKeys.length, 5);
  assert.equal(autoSplit.strictlySeparated, true);
});

test('GeminiKeyRotator bascule sur 429 et met en quarantaine sur 401', async () => {
  let now = 1_000_000;
  const rotator = new GeminiKeyRotator(['k1-aaaa', 'k2-bbbb', 'k3-cccc'], {
    poolName: 'chat',
    rateLimitCooldownMs: 60_000,
    invalidCooldownMs: 300_000,
    nowFn: () => now,
    clientFactory: (k) => ({ key: k }),
  });

  const seen = [];
  const res = await rotator.execute(async (client) => {
    seen.push(client.key);
    if (client.key === 'k1-aaaa') {
      const err = new Error('RESOURCE_EXHAUSTED 429');
      err.status = 429;
      throw err;
    }
    if (client.key === 'k2-bbbb') {
      const err = new Error('API_KEY_INVALID');
      err.status = 401;
      throw err;
    }
    return 'ok-k3';
  });

  assert.equal(res, 'ok-k3');
  assert.deepEqual(seen, ['k1-aaaa', 'k2-bbbb', 'k3-cccc']);
  const status = rotator.getStatus();
  assert.equal(status[0].status, 'rate_limited');
  assert.equal(status[1].status, 'invalid');
  assert.equal(status[2].status, 'ready');
  assert.equal(status[2].successes, 1);
});

test('GeminiClient isole strictement chatRotator et learnerRotator', async () => {
  const chatUsed = [];
  const learnUsed = [];

  const chatRotator = new GeminiKeyRotator(['c1', 'c2', 'c3', 'c4', 'c5'], {
    poolName: 'chat',
    clientFactory: (k) => ({
      models: {
        generateContent: async () => {
          chatUsed.push(k);
          return { text: '{"reply":"eh bah","mood":"blase"}', functionCalls: [] };
        },
      },
    }),
  });

  const learnRotator = new GeminiKeyRotator(['l1', 'l2', 'l3', 'l4', 'l5'], {
    poolName: 'learn',
    clientFactory: (k) => ({
      models: {
        generateContent: async () => {
          learnUsed.push(k);
          return { text: '{"dominant_lang":"fr"}' };
        },
      },
    }),
  });

  const gemini = new GeminiClient({ chatRotator, learnerRotator: learnRotator });
  await gemini.generateWithTools({
    systemInstruction: 'test',
    contents: [{ role: 'user', parts: [{ text: 'yo' }] }],
  });
  await gemini.generateJson({ systemInstruction: 'learn', prompt: 'test' });

  assert.equal(chatUsed.length, 1);
  assert.equal(learnUsed.length, 1);
  assert.equal(chatUsed[0].startsWith('c'), true);
  assert.equal(learnUsed[0].startsWith('l'), true);
});
