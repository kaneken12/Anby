import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/db/memory.js';
import { LowerTowerClient, formatBankAccountSheet, normalizeCurrency, normalizePlayerClass } from '../src/lowerTower/client.js';

function makeMockLowerTower({ failCredit = false } = {}) {
  const calls = [];
  const players = [
    { id: 'u1', display_name: 'Ken', pseudo: 'Ken', class: 'Dante', level: 5, status: 'active', phone: '237692798136', ac: 10000, gem: 20, roles: ['owner'], union_id: null },
    { id: 'u2', display_name: 'Alya', pseudo: 'Alya', class: 'Silent', level: 3, status: 'active', phone: '237655443322', ac: 2500, gem: 5, roles: ['player'], union_id: null },
  ];

  const makeSb = () => ({
    auth: {
      signInWithPassword: async ({ email }) => ({ data: { user: { id: 'u1' }, session: { access_token: 'a', refresh_token: 'r' } }, error: null }),
      setSession: async () => ({ data: { session: { access_token: 'a', refresh_token: 'r' } }, error: null }),
    },
    rpc: async (name, args) => {
      calls.push({ name, args });
      if (name === 'my_permissions') return { data: [{ role: 'owner', permissions: ['adjust_balances'] }], error: null };
      if (name === 'admin_list_players') return { data: players.map((p) => ({ ...p })), error: null };
      if (name === 'bank_accounts') {
        return {
          data: players.map((p) => ({
            account_type: 'player',
            account_id: p.id,
            display_name: p.display_name,
            pseudo: p.pseudo,
            class: p.class,
            ac: p.ac,
            gem: p.gem,
            updated_at: '2026-12-27T12:00:00Z',
            updated_by: 'L. Lycoris',
          })),
          error: null,
        };
      }
      if (name === 'admin_adjust_balance') {
        const target = players.find((p) => p.id === args._user_id);
        if (!target) return { data: null, error: { message: 'not found' } };
        if (failCredit && args._direction === 'credit' && args._user_id === 'u2') {
          return { data: null, error: { message: 'credit failed' } };
        }
        const delta = args._direction === 'credit' ? args._amount : -args._amount;
        if (args._currency === 'AC') target.ac += delta;
        else target.gem += delta;
        return { data: 'tx-1', error: null };
      }
      return { data: null, error: null };
    },
  });

  const mem = new MemoryStore(':memory:');
  const client = new LowerTowerClient({
    supabaseUrl: 'https://mock.supabase.local',
    supabaseKey: 'sb_publishable_mock',
    admins: [{ phone: '237692798136', password: 'secret' }],
    memory: mem,
    clientFactory: () => makeSb(),
  });
  return { client, players, calls, mem };
}

test('LowerTowerClient ajuste les soldes et effectue les transferts sur Supabase', async () => {
  const { client, players, calls, mem } = makeMockLowerTower();
  try {
    await client.init();

    const adj = await client.adjustBalance({
      targetQuery: '@Alya',
      currency: 'AC',
      delta: 1500,
      reason: 'Récompense quête',
    });
    assert.equal(adj.ok, true);
    assert.equal(adj.newAc, 4000);
    assert.equal(players[1].ac, 4000);

    const tr = await client.transferFunds({
      senderPhone: '237692798136',
      recipientQuery: 'Alya',
      currency: 'GEM',
      amount: 5,
    });
    assert.equal(tr.ok, true);
    assert.equal(players[0].gem, 15);
    assert.equal(players[1].gem, 10);

    const badTr = await client.transferFunds({
      senderPhone: '237655443322',
      recipientQuery: 'Ken',
      currency: 'AC',
      amount: 999999,
    });
    assert.equal(badTr.ok, false);
    assert.equal(badTr.code, 'insufficient');
    assert.ok(calls.some((c) => c.name === 'admin_adjust_balance'));
  } finally {
    mem.close();
  }
});

test('LowerTowerClient compense le débit si le crédit échoue en transfert assisté', async () => {
  const { client, players, mem } = makeMockLowerTower({ failCredit: true });
  try {
    await client.init();
    await assert.rejects(() =>
      client.transferFunds({ senderPhone: '237692798136', recipientQuery: 'Alya', currency: 'AC', amount: 500 })
    );
    // Le solde de Ken doit avoir été restauré à 10000
    assert.equal(players[0].ac, 10000);
    assert.equal(players[1].ac, 2500);
  } finally {
    mem.close();
  }
});

test('Helpers Lower Tower (monnaies, classes, formatage fiche)', () => {
  assert.equal(normalizeCurrency('gems'), 'GEM');
  assert.equal(normalizeCurrency('abyss coins'), 'AC');
  assert.equal(normalizePlayerClass('dante'), 'Dante');
  const card = formatBankAccountSheet({
    account_type: 'player',
    display_name: 'Ken',
    pseudo: 'Ken',
    class: 'Dante',
    gem: 20,
    ac: 10000,
    updated_at: '2026-12-27T12:00:00Z',
    updated_by: 'L. Lycoris',
  }, 1);
  assert.equal(card.includes('LOWER TOWER') || card.includes('𝗟𝗢𝗪𝗘𝗥 𝗧𝗢𝗪𝗘𝗥'), true);
  assert.equal(card.includes('10.000🪙'), true);
});
