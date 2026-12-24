import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import Stripe from 'stripe';
import { processEvent, assertTestKey } from './core.mjs';

export function makeServer({pool,stripe,signingSecret,retrieveSession=(id)=>stripe.checkout.sessions.retrieve(id,{expand:['line_items']})}) {
  return createServer(async (req,res)=>{
    const respond=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
    if(req.method==='GET' && ['/success','/cancel'].includes(req.url?.split('?')[0])) {
      return respond(200,{message:req.url.startsWith('/success')?'Payment return received. Access depends on verified payment confirmation.':'Checkout cancelled. No access granted by this page.'});
    }
    if(req.method!=='POST' || req.url!=='/webhook') return respond(404,{error:'Not found'});
    const chunks=[]; let size=0;
    try {
      for await(const chunk of req) {
        size+=chunk.length;
        if(size>1024*1024) { res.writeHead(413);res.end();return; }
        chunks.push(chunk);
      }
    } catch { return respond(400,{error:'Invalid body'}); }
    let event;
    try {
      event=stripe.webhooks.constructEvent(Buffer.concat(chunks),req.headers['stripe-signature'],signingSecret);
    } catch { return respond(400,{error:'Invalid signature'}); }
    try {
      const outcome=await processEvent(pool,event,retrieveSession);
      return respond(200,{received:true,outcome});
    } catch {
      // Do not leak connection strings, payment data or provider errors into HTTP responses.
      console.error('Webhook processing failed; verified delivery should retry.');
      return respond(503,{error:'Retryable processing failure'});
    }
  });
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  assertTestKey(process.env.STRIPE_SECRET_KEY);
  const {DATABASE_URL,STRIPE_SECRET_KEY,STRIPE_WEBHOOK_SECRET,PORT='4242'}=process.env;
  if(!DATABASE_URL || !STRIPE_WEBHOOK_SECRET?.startsWith('whsec_') || STRIPE_WEBHOOK_SECRET.includes('REPLACE')) throw new Error('Configure a test secret and development database.');
  const pool=new pg.Pool({connectionString:DATABASE_URL,max:5,connectionTimeoutMillis:5000});
  const stripe=new Stripe(STRIPE_SECRET_KEY,{timeout:5000,maxNetworkRetries:1});
  const server=makeServer({pool,stripe,signingSecret:STRIPE_WEBHOOK_SECRET});
  server.listen(Number(PORT),'127.0.0.1',()=>console.log('Sandbox webhook listening at http://127.0.0.1:'+PORT));
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>server.close(()=>pool.end()));
}
