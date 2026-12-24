import { randomUUID } from 'node:crypto';
export const eventTypes = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed'
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const key = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export class Retryable extends Error {}
export function assertTestKey(k) {
  if (!/^sk_test_/.test(k ?? '') || k.includes('REPLACE')) throw new Error('Use a Stripe sandbox/test secret key only.');
}
export async function createOrder(pool, {organizationId, workspaceKey, priceId, cents}) {
  if (!key.test(organizationId) || !key.test(workspaceKey) || !/^price_/.test(priceId) || !Number.isInteger(cents) || cents <= 0)
    throw new Error('Invalid workspace or fixed one-time Price configuration.');
  const result = await pool.query(
    `INSERT INTO pass_orders(id, organization_id, workspace_key, stripe_price_id, expected_cents, currency)
     VALUES($1,$2,$3,$4,$5,'usd')
     ON CONFLICT (organization_id, workspace_key) DO NOTHING RETURNING *`,
    [randomUUID(),organizationId,workspaceKey,priceId,cents]);
  const order = result.rows[0] ?? (await pool.query(
    'SELECT * FROM pass_orders WHERE organization_id=$1 AND workspace_key=$2',[organizationId,workspaceKey])).rows[0];
  if (order.stripe_price_id !== priceId || order.expected_cents !== cents) throw new Error('Existing order has a different Price; reconcile manually.');
  return order;
}
export async function bindSession(pool, orderId, sessionId) {
  const r = await pool.query(`UPDATE pass_orders SET stripe_session_id=$2 WHERE id=$1
    AND (stripe_session_id IS NULL OR stripe_session_id=$2) RETURNING id`,[orderId,sessionId]);
  if (!r.rowCount) throw new Error('Order is already bound to a different Checkout Session.');
}
export async function hasWorkspaceAccess(pool, organizationId, workspaceKey) {
  return (await pool.query('SELECT 1 FROM workspace_grants WHERE organization_id=$1 AND workspace_key=$2',
    [organizationId,workspaceKey])).rowCount === 1;
}
function matches(order,s) {
  const items=s.line_items?.data;
  return s.object==='checkout.session' && s.livemode===false && s.mode==='payment' &&
    s.client_reference_id===order.id && s.metadata?.workspace_pass_order===order.id &&
    s.amount_total===order.expected_cents && s.currency===order.currency &&
    s.line_items?.has_more===false && Array.isArray(items) && items.length===1 &&
    items[0].quantity===1 && items[0].price?.id===order.stripe_price_id;
}
export async function processEvent(pool,event,retrieveSession) {
  if (!eventTypes.has(event.type)) return 'ignored_event';
  const sid=event.data?.object?.id;
  if (event.livemode!==false || typeof event.id!=='string' || !/^evt_/.test(event.id) ||
      typeof sid!=='string' || !/^cs_test_/.test(sid)) return 'ignored_mode';
  // Retrieve canonical current state, not a potentially stale event snapshot.
  // Never use metadata to override the server-created order/session binding.
  const session=await retrieveSession(sid);
  if (session.id!==sid) throw new Retryable('Provider returned unexpected session.');
  const oid=session.metadata?.workspace_pass_order;
  if (typeof oid!=='string' || !uuid.test(oid)) return 'unknown_order';
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const order=(await client.query('SELECT * FROM pass_orders WHERE id=$1 FOR UPDATE',[oid])).rows[0];
    if (!order) { await client.query('COMMIT'); return 'unknown_order'; }
    if (order.stripe_session_id===null) throw new Retryable('Checkout binding pending; retry webhook.');
    if (order.stripe_session_id!==sid) { await client.query('COMMIT'); return 'unknown_session'; }
    const receipt=await client.query(`INSERT INTO webhook_receipts
      (stripe_event_id, stripe_session_id, event_type, outcome, order_id) VALUES($1,$2,$3,'checking',$4)
      ON CONFLICT (stripe_event_id) DO NOTHING RETURNING stripe_event_id`,[event.id,sid,event.type,oid]);
    if (!receipt.rowCount) { await client.query('COMMIT'); return 'duplicate_event'; }
    let outcome;
    if (!matches(order,session)) outcome='mismatch';
    else if (session.status!=='complete' || session.payment_status!=='paid') outcome='not_paid';
    else {
      const grant=await client.query(`INSERT INTO workspace_grants(order_id,organization_id,workspace_key)
        VALUES($1,$2,$3) ON CONFLICT (order_id) DO NOTHING RETURNING order_id`,
        [oid,order.organization_id,order.workspace_key]);
      outcome=grant.rowCount ? 'granted' : 'already_granted';
      if (grant.rowCount) await client.query(`INSERT INTO provision_outbox(order_id,organization_id,workspace_key)
        VALUES($1,$2,$3)`,[oid,order.organization_id,order.workspace_key]);
    }
    await client.query('UPDATE webhook_receipts SET outcome=$2 WHERE stripe_event_id=$1',[event.id,outcome]);
    await client.query('COMMIT');
    return outcome;
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally { client.release(); }
}
