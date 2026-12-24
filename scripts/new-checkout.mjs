import pg from 'pg';
import Stripe from 'stripe';
import {assertTestKey,createOrder,bindSession} from '../src/core.mjs';
const {DATABASE_URL,STRIPE_SECRET_KEY,STRIPE_PRICE_ID,PASS_PRICE_CENTS,BASE_URL}=process.env;
assertTestKey(STRIPE_SECRET_KEY);
if (!DATABASE_URL || !BASE_URL) throw new Error('Set local/dev configuration.');
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE_URL)) throw Error('This sandbox starter accepts only a local callback origin.');
const pool=new pg.Pool({connectionString:DATABASE_URL,max:2});
try {
 const stripe=new Stripe(STRIPE_SECRET_KEY);
 const price=await stripe.prices.retrieve(STRIPE_PRICE_ID);
 const cents=Number(PASS_PRICE_CENTS);
 if(price.livemode || !price.active || price.type!=='one_time' || price.currency!=='usd' || price.unit_amount!==cents)
   throw Error('Configured sandbox Price is not the expected fixed one-time USD amount.');
 const [organizationId,workspaceKey]=process.argv.slice(2);
 if(!organizationId||!workspaceKey)throw Error('Usage: npm run checkout -- demo-org workshop-a');
 const order=await createOrder(pool,{organizationId,workspaceKey,priceId:STRIPE_PRICE_ID,cents});
 if(order.stripe_session_id){
   const existing=await stripe.checkout.sessions.retrieve(order.stripe_session_id);
   console.log(existing.status==='open' && existing.url ? existing.url : 'Existing order Session is '+existing.status+'; no replacement or charge attempted.');
 } else {
   // Stripe can prune idempotency keys after 24h. Fail closed on a stranded old order.
   if(Date.now()-new Date(order.created_at).valueOf()>23*3600*1000)throw Error('Order is too old for automatic Checkout retry; reconcile manually.');
   const session=await stripe.checkout.sessions.create({
      mode:'payment', line_items:[{price:STRIPE_PRICE_ID,quantity:1}], client_reference_id:order.id,
      metadata:{workspace_pass_order:order.id}, adaptive_pricing:{enabled:false},
      success_url:BASE_URL+'/success',cancel_url:BASE_URL+'/cancel'
   },{idempotencyKey:'workspace-pass:'+order.id});
   await bindSession(pool,order.id,session.id);
   console.log(session.url);
 }
}finally{await pool.end();}
