import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { Service } from '../src/service.js';
import { commands } from '../src/commands/index.js';

const config = { collectorId: '99999', liveMode: false, staffChannelId: 'staff', staffRoleId: 'staff-role', guildId: 'guild', maxOpenOrders: 3, maxOrderCents: 100000, reminderDays: 3 };
function setup(t) {
  const store = new Store(':memory:', config);
  t.after(() => store.close());
  store.create({ id: 'order', guild_id: 'guild', channel_id: 'channel', buyer_id: 'buyer', seller_id: 'seller', description: 'Produto', amount_cents: 1000 });
  store.checkout('order', { id: 'preference', url: 'https://example.com/pay' });
  const payment = { id: 123, external_reference: 'order', collector_id: 99999, live_mode: false, currency_id: 'BRL', transaction_amount: 10, status: 'approved', status_detail: 'accredited', transaction_amount_refunded: 0, money_release_status: 'released', date_last_updated: '2026-09-28T12:00:00Z' };
  const service = new Service(store, { searchPayments: async () => [payment], getPayment: async () => payment });
  return { store, service, config };
}
function interaction(user, options = {}) {
  return { user: { id: user }, guildId: 'guild', channelId: 'channel', memberPermissions: { has: () => false }, member: { roles: { cache: new Set(user === 'staff' ? ['staff-role'] : []) } }, options: { getString: key => options[key] }, editReply: async payload => payload };
}
const execute = (name, i, ctx) => commands.find(command => command.data.name === name).execute(i, ctx);

test('Fluxo completo pelos comandos: conciliação, confirmação, reserva e comprovante', async t => {
  const ctx = setup(t);
  await execute('reconciliar-pedido', interaction('staff'), ctx);
  assert.equal(ctx.store.get('order').status, 'pago');
  await execute('confirmar-recebimento', interaction('buyer'), ctx);
  await execute('preparar-repasse', interaction('staff'), ctx);
  const payout = ctx.store.db.prepare('SELECT * FROM payouts').get();
  assert.equal(payout.operator, 'staff');
  await execute('registrar-repasse', interaction('staff', { operacao: payout.operation_id, comprovante: 'bank-reference-001' }), ctx);
  assert.equal(ctx.store.get('order').status, 'repassado');
  const status = await execute('pedido-status', interaction('buyer'), ctx);
  assert.match(status.content, /repassado/);
  assert.match(status.content, /registrado/);
});

for (const name of ['pedido-status', 'reconciliar-pedido', 'preparar-repasse', 'registrar-repasse', 'cancelar-pedido', 'liberar-manual', 'abrir-disputa', 'confirmar-recebimento']) {
  test(`${name}: usuário externo não pode consultar ou alterar pedido`, async t => {
    const ctx = setup(t);
    await assert.rejects(() => execute(name, interaction('outsider'), ctx));
    assert.equal(ctx.store.get('order').status, 'aguardando_pagamento');
    assert.equal(ctx.store.db.prepare('SELECT count(*) AS n FROM payouts').get().n, 0);
  });
}

test('Comando rejeita pedido de outro servidor', async t => {
  const ctx = setup(t), i = interaction('staff');
  i.guildId = 'another-guild';
  await assert.rejects(() => execute('reconciliar-pedido', i, ctx), /servidor/);
});

test('Staff pode resolver disputa paga e solicitar reembolso sem registrar transferência', async t => {
  const ctx = setup(t);
  await execute('abrir-disputa', interaction('buyer', { motivo: 'Produto não recebido' }), ctx);
  await execute('liberar-manual', interaction('staff', { decisao: 'cancelar', motivo: 'Reembolso acordado' }), ctx);
  assert.equal(ctx.store.get('order').status, 'reembolso_pendente');
  assert.equal(ctx.store.get('order').released_at, null);
  assert.equal(ctx.store.db.prepare('SELECT count(*) AS n FROM payouts').get().n, 0);
});
