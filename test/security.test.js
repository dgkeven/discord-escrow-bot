import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createWebhookServer } from '../src/server.js';
import { Readable } from 'node:stream';
import { Store } from '../src/db.js';
import { execute as sell } from '../src/commands/vender.js';

test('Tráfego anônimo não esgota a cota dos webhooks autenticados', async t => {
  t.mock.method(Date, 'now', () => 1800000000000);
  const secret='test-secret', persisted=[];
  const server=createWebhookServer({store:{enqueue:(...args)=>persisted.push(args)},config:{webhookSecret:secret}});
  const handle=server.listeners('request')[0];
  const signature=createHmac('sha256',secret).update('id:123;request-id:test;ts:1704908010;').digest('hex');
  const valid={'content-type':'application/json','x-request-id':'test','x-signature':`ts=1704908010,v1=${signature}`};
  async function request(headers, body) {
    const req=Readable.from([Buffer.from(body)]);
    Object.assign(req,{method:'POST',url:'/webhooks/mercadopago?data.id=123',headers});
    let status;
    await handle(req,{setHeader(){},writeHead(value){status=value;},end(){}});
    return status;
  }
  const body=JSON.stringify({type:'payment',data:{id:'123'}});
  for(let n=0;n<220;n++) {
    assert.equal(await request({'content-type':'text/plain'},body),415);
    assert.equal(await request({...valid,'x-signature':'invalid'},body),401);
  }
  assert.equal(persisted.length,0);
  for(let n=0;n<200;n++)assert.equal(await request(valid,body),200);
  assert.equal(await request(valid,body),429);
  assert.equal(persisted.length,200);
});

function sellingFixture(t) {
  const config={collectorId:'99999',liveMode:false,staffChannelId:'staff',staffRoleId:'staff-role',maxOpenOrders:1,maxOrderCents:100000};
  const store=new Store(':memory:',config);t.after(()=>store.close());
  const calls={members:0,channels:0};
  const ctx={store,config,client:{user:{id:'bot'}},mp:{createPreference:async()=>({id:'pref',url:'https://example.com/pay'})}};
  const interaction=id=>({id,user:{id:'seller'},guildId:'guild',guild:{roles:{everyone:{id:'everyone'}},members:{fetch:async()=>{calls.members++;}},channels:{create:async()=>{calls.channels++;return{id:'channel',delete:async()=>{}};}}},options:{getUser:()=>({id:'buyer',bot:false}),getString:()=>'Produto',getNumber:()=>10},editReply:async()=>{}});
  return {store,ctx,calls,interaction};
}

test('Vendedor no limite não cria nem consulta recursos Discord', async t => {
  const {store,ctx,calls,interaction}=sellingFixture(t);
  store.create({id:'existing',guild_id:'guild',channel_id:'existing-channel',buyer_id:'buyer',seller_id:'seller',description:'Produto',amount_cents:1000});
  for(let n=0;n<10;n++)await assert.rejects(()=>sell(interaction(String(n)),ctx),/Limite/);
  assert.deepEqual(calls,{members:0,channels:0});
});

test('Criações simultâneas do mesmo vendedor reservam apenas um canal', async t => {
  const {ctx,calls,interaction}=sellingFixture(t);
  const results=await Promise.allSettled([sell(interaction('1'),ctx),sell(interaction('2'),ctx)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.deepEqual(calls,{members:1,channels:1});
});

test('Falha Discord mantém cooldown e permite nova tentativa depois do prazo', async t => {
  let now=1800000000000;t.mock.method(Date,'now',()=>now);
  const {ctx,calls,interaction}=sellingFixture(t);
  const bad=interaction('1');bad.guild.channels.create=async()=>{calls.channels++;throw Error('Discord indisponível');};
  await assert.rejects(()=>sell(bad,ctx),/indisponível/);
  await assert.rejects(()=>sell(interaction('2'),ctx),/Aguarde/);
  assert.equal(calls.channels,1);
  now+=10001;
  await sell(interaction('3'),ctx);
  assert.equal(calls.channels,2);
});

test('HTTP rejeita corpo inválido, excessivo, assinatura forjada e ID adulterado sem persistir', async t => {
  const secret = 'local-test-secret';
  const persisted = [];
  const server = createWebhookServer({ store: { enqueue: (...args) => persisted.push(args) }, config: { webhookSecret: secret } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/webhooks/mercadopago?data.id=123`;
  const requestId = 'security-test', ts = '1704908010';
  const digest = createHmac('sha256', secret).update(`id:123;request-id:${requestId};ts:${ts};`).digest('hex');
  const headers = { 'content-type': 'application/json', 'x-request-id': requestId, 'x-signature': `ts=${ts},v1=${digest}` };
  const valid = JSON.stringify({ type: 'payment', data: { id: '123' } });
  for (const [body, extra, expected] of [
    [valid, { 'content-type': 'text/plain' }, 415],
    ['{', {}, 400],
    ['x'.repeat(17000), {}, 413],
    [valid, { 'x-signature': `ts=${ts},v1=${'0'.repeat(64)}` }, 401],
    [JSON.stringify({ type: 'payment', data: { id: '456' } }), {}, 401],
  ]) {
    const response = await fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body });
    await response.text();
    assert.equal(response.status, expected);
    assert.equal(persisted.length, 0);
  }
  const response = await fetch(url, { method: 'POST', headers, body: valid });
  await response.text();
  assert.equal(response.status, 200);
  assert.equal(persisted.length, 1);
});
