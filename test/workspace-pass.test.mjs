import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import Stripe from 'stripe';
import {assertTestKey,createOrder,bindSession,hasWorkspaceAccess,processEvent,Retryable} from '../src/core.mjs';
import {makeServer} from '../src/server.mjs';
if (!process.env.TEST_DB_URL?.includes('host=%2Ftmp%2Fworkspace-pass.')) throw Error('Tests require disposable private local fixture DB.');
const pool=new pg.Pool({connectionString:process.env.TEST_DB_URL,max:20});
const stripe=new Stripe('sk_test_fixture_local_only');
const secret='whsec_fixture_local_only';
let serial=0;
const cfg={priceId:'price_demo',cents:2500};
const event=(order,type='checkout.session.completed',id='evt_'+(++serial))=>({
 id,type,livemode:false,data:{object:{id:order.stripe_session_id}}});
const session=(order,patch={})=>({
 id:order.stripe_session_id,object:'checkout.session',livemode:false,mode:'payment',status:'complete',
 client_reference_id:order.id,metadata:{workspace_pass_order:order.id},
 payment_status:'paid',amount_total:2500,currency:'usd',
 line_items:{has_more:false,data:[{quantity:1,price:{id:'price_demo'}}]},...patch
});
async function order(name,org='synthetic-org'){
 const row=await createOrder(pool,{organizationId:org,workspaceKey:name,...cfg});
 await bindSession(pool,row.id,'cs_test_'+row.id.replaceAll('-',''));
 return {...row,stripe_session_id:'cs_test_'+row.id.replaceAll('-','')};
}
const count=async(table,o)=>(await pool.query('SELECT count(*)::int AS n FROM '+table+' WHERE order_id=$1',[o.id])).rows[0].n;
const run=(o,s=session(o),e=event(o))=>processEvent(pool,e,async()=>s);
before(async()=>await pool.query(await readFile(new URL('../sql/001_workspace_pass.sql',import.meta.url),'utf8')));
after(async()=>pool.end());

test('live or placeholder Stripe secret rejected',()=>{
 assert.throws(()=>assertTestKey('sk_live_dont_use'));
 assert.throws(()=>assertTestKey('sk_test_REPLACE'));
 assert.doesNotThrow(()=>assertTestKey('sk_test_fixture'));
});
test('duplicate purchase intent reuses same order; competing price rejected',async()=>{
 const a=await createOrder(pool,{organizationId:'test-org',workspaceKey:'same',...cfg});
 const b=await createOrder(pool,{organizationId:'test-org',workspaceKey:'same',...cfg});
 assert.equal(a.id,b.id);
 await assert.rejects(()=>createOrder(pool,{organizationId:'test-org',workspaceKey:'same',...cfg,cents:1000}),/different Price/);
});
test('concurrent deliveries, distinct event IDs and exact repeats create one grant/outbox row',async()=>{
 const o=await order('racing');
 const es=Array.from({length:16},()=>event(o));
 const outcomes=await Promise.all([...es,...es].map(e=>run(o,session(o),e)));
 assert.equal(outcomes.filter(x=>x==='granted').length,1);
 assert.equal(outcomes.filter(x=>x==='already_granted').length,15);
 assert.equal(outcomes.filter(x=>x==='duplicate_event').length,16);
 assert.equal(await count('workspace_grants',o),1);
 assert.equal(await count('provision_outbox',o),1);
 assert.equal(await count('webhook_receipts',o),16);
 assert.equal(await hasWorkspaceAccess(pool,o.organization_id,o.workspace_key),true);
 assert.equal(await hasWorkspaceAccess(pool,'another-tenant',o.workspace_key),false);
});
test('unpaid completion and failure do not unlock; async paid event unlocks; later stale notification does not revoke',async()=>{
 const o=await order('delayed');
 assert.equal(await run(o,session(o,{payment_status:'unpaid'})),'not_paid');
 assert.equal(await hasWorkspaceAccess(pool,o.organization_id,o.workspace_key),false);
 assert.equal(await run(o,session(o,{payment_status:'unpaid'}),event(o,'checkout.session.async_payment_failed')),'not_paid');
 assert.equal(await run(o,session(o),event(o,'checkout.session.async_payment_succeeded')),'granted');
 // A stale event snapshot says unpaid, but retrieved canonical session says paid.
 const older=event(o);
 older.data.object.payment_status='unpaid';
 assert.equal(await run(o,session(o),older),'already_granted');
 assert.equal(await count('workspace_grants',o),1);
});
test('unknown order and unbound session fail closed; binding retry converges',async()=>{
 const pending=await createOrder(pool,{organizationId:'pending-org',workspaceKey:'pending',...cfg});
 const o={...pending,stripe_session_id:'cs_test_pending'};
 const e=event(o);
 await assert.rejects(()=>run(o,session(o),e),Retryable);
 assert.equal(await count('webhook_receipts',o),0);
 await bindSession(pool,o.id,o.stripe_session_id);
 assert.equal(await run(o,session(o),e),'granted');
 const foreign=await order('foreign');
 assert.equal(await run(foreign,session(foreign,{metadata:{workspace_pass_order:'00000000-0000-0000-0000-000000000000'}})),'unknown_order');
 assert.equal(await count('workspace_grants',foreign),0);
});
test('signed provider session for different tenant/order cannot rebind order',async()=>{
 const a=await order('shared','a-org'), b=await order('shared','b-org');
 const fabricated={...session(a),id:b.stripe_session_id};
 assert.equal(await run(b,fabricated),'unknown_session');
 await assert.rejects(()=>bindSession(pool,a.id,b.stripe_session_id),/different Checkout Session/);
 assert.equal(await count('workspace_grants',a),0);
 assert.equal(await count('workspace_grants',b),0);
});
test('incorrect amount, currency, price, quantity, mode, line-item pagination fail closed',async()=>{
 const patches=[
  {amount_total:2499},{currency:'eur'},{mode:'subscription'},{livemode:true},
  {client_reference_id:'another-order'},
  {line_items:{has_more:false,data:[{quantity:2,price:{id:'price_demo'}}]}},
  {line_items:{has_more:false,data:[{quantity:1,price:{id:'price_other'}}]}},
  {line_items:{has_more:true,data:[{quantity:1,price:{id:'price_demo'}}]}}
 ];
 for(const [i,p] of patches.entries()){
  const o=await order('mismatch-'+i);
  assert.equal(await run(o,session(o,p)),'mismatch');
  assert.equal(await count('workspace_grants',o),0);
 }
});
test('live/irrelevant event is ignored without calling provider',async()=>{
 const o=await order('other-event');
 const never=()=>assert.fail('provider should not be called');
 assert.equal(await processEvent(pool,{...event(o),livemode:true},never),'ignored_mode');
 assert.equal(await processEvent(pool,event(o,'charge.refunded'),never),'ignored_event');
});
test('outbox failure rolls back receipt and grant; identical delivery can be retried',async()=>{
 const o=await order('rollback');
 const e=event(o);
 // Fault injection in the isolated test DB: intentionally reject this outbox insert.
 await pool.query("ALTER TABLE provision_outbox ADD CONSTRAINT fixture_failure CHECK (workspace_key <> 'rollback')");
 try{
   await assert.rejects(()=>run(o,session(o),e),/fixture_failure/);
   assert.equal(await count('webhook_receipts',o),0);
   assert.equal(await count('workspace_grants',o),0);
   assert.equal(await count('provision_outbox',o),0);
 }finally{await pool.query('ALTER TABLE provision_outbox DROP CONSTRAINT fixture_failure');}
 assert.equal(await run(o,session(o),e),'granted');
 assert.equal(await count('provision_outbox',o),1);
});
test('actual HTTP signature verification denies forged body and accepts valid synthetic delivery',async()=>{
 const o=await order('http');
 const body=JSON.stringify(event(o));
 const signature=stripe.webhooks.generateTestHeaderString({payload:body,secret});
 let retrieved=0;
 const server=makeServer({pool,stripe,signingSecret:secret,retrieveSession:async()=>{retrieved++;return session(o);}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const root='http://127.0.0.1:'+server.address().port;
 try{
  const request=(payload,sig)=>fetch(root+'/webhook',{method:'POST',body:payload,headers:{'stripe-signature':sig}});
  assert.equal((await request(body+' ',signature)).status,400);
  assert.equal((await request(body,'bad')).status,400);
  assert.equal(retrieved,0);
  assert.equal((await fetch(root+'/success')).status,200);
  assert.equal(await hasWorkspaceAccess(pool,o.organization_id,o.workspace_key),false);
  const verified=await request(body,signature);
  assert.equal(verified.status,200);
  assert.equal((await verified.json()).outcome,'granted');
  assert.equal(await hasWorkspaceAccess(pool,o.organization_id,o.workspace_key),true);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
