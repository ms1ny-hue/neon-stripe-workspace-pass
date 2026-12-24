import {readFile} from 'node:fs/promises';
import pg from 'pg';
import Stripe from 'stripe';
import {createOrder,bindSession,hasWorkspaceAccess} from '../src/core.mjs';
import {makeServer} from '../src/server.mjs';
if(!process.env.TEST_DB_URL?.includes('host=%2Ftmp%2Fworkspace-pass.'))throw Error('Run via npm run demo (disposable local fixture only).');
const pool=new pg.Pool({connectionString:process.env.TEST_DB_URL});
const stripe=new Stripe('sk_test_fixture_only');
const secret='whsec_fixture_only';
await pool.query(await readFile(new URL('../sql/001_workspace_pass.sql',import.meta.url),'utf8'));
const order=await createOrder(pool,{organizationId:'demo-design-studio',workspaceKey:'client-review-room',priceId:'price_fixture',cents:2500});
const sid='cs_test_workshop_fixture';
await bindSession(pool,order.id,sid);
let canonical={id:sid,object:'checkout.session',livemode:false,mode:'payment',status:'complete',
 client_reference_id:order.id,metadata:{workspace_pass_order:order.id},payment_status:'unpaid',
 amount_total:2500,currency:'usd',line_items:{has_more:false,data:[{quantity:1,price:{id:'price_fixture'}}]}};
const server=makeServer({pool,stripe,signingSecret:secret,retrieveSession:async()=>canonical});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;
const send=async(type,id)=>{
 const body=JSON.stringify({id,type,livemode:false,data:{object:{id:sid}}});
 const res=await fetch(base+'/webhook',{method:'POST',body,headers:{'stripe-signature':stripe.webhooks.generateTestHeaderString({payload:body,secret})}});
 return res.json();
};
try {
 console.log('FIXTURE ONLY: one-time workspace pass, USD 25.00; no actual charge or cloud request.');
 console.log('Access before payment:',await hasWorkspaceAccess(pool,order.organization_id,order.workspace_key));
 console.log('Unpaid checkout:',await send('checkout.session.completed','evt_fixture_waiting'));
 canonical={...canonical,payment_status:'paid'};
 console.log('Payment confirmed:',await send('checkout.session.async_payment_succeeded','evt_fixture_paid'));
 console.log('Replay same event:',await send('checkout.session.async_payment_succeeded','evt_fixture_paid'));
 console.log('Access for purchaser:',await hasWorkspaceAccess(pool,order.organization_id,order.workspace_key));
 console.log('Access for another organization:',await hasWorkspaceAccess(pool,'other-org',order.workspace_key));
 console.log('Durable provisioning jobs:',(await pool.query('SELECT count(*)::int AS n FROM provision_outbox')).rows[0].n);
}finally{
 await new Promise(resolve=>server.close(resolve));
 await pool.end();
}
