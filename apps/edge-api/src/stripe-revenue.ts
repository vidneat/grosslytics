/** Stripe records amounts and fees in minor units. A settlement fee can only be used in the site's currency. */
export function stripeFee(balance: any, currency: string): number | null {
	return balance?.currency === currency && Number.isSafeInteger(balance.fee) ? balance.fee : null;
}

export const stripeId = (value: any): string => typeof value === 'string' ? value : typeof value?.id === 'string' ? value.id : '';

export async function saveStripeActivity(db: D1Database, siteId: string, kind: 'charge' | 'refund' | 'snapshot', obj: any, observedAt: number) {
	const id = stripeId(obj);
	const charge = kind === 'refund' ? stripeId(obj.charge) : id;
	const reference = stripeId(obj.payment_intent) || charge;
	const invoice = kind === 'refund' ? '' : stripeId(obj.invoice);
	const currency = obj.currency?.toLowerCase?.();
	const amount = kind === 'charge' ? obj.amount_captured : kind === 'snapshot' ? obj.amount_refunded : obj.status === 'succeeded' ? obj.amount : 0;
	if (!id || !reference || typeof currency !== 'string' || !/^[a-z]{3}$/.test(currency)
		|| !Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(obj.created)
		|| (kind === 'charge' && (!obj.paid || !obj.captured))
		|| (kind === 'refund' && !['succeeded', 'pending', 'failed', 'canceled', 'requires_action'].includes(obj.status))) return false;

	const statements = [
		db.prepare(
			`INSERT INTO stripe_activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (site_id, stripe_id, kind) DO UPDATE SET
			   reference_id = excluded.reference_id, charge_id = excluded.charge_id, amount_cents = excluded.amount_cents,
			   fee_cents = COALESCE(excluded.fee_cents, stripe_activity.fee_cents),
			   created_at = excluded.created_at, observed_at = excluded.observed_at
			 WHERE (excluded.observed_at > stripe_activity.observed_at
			   OR (excluded.observed_at = stripe_activity.observed_at AND (
			     excluded.amount_cents = stripe_activity.amount_cents
			     OR (excluded.kind = 'snapshot' AND excluded.amount_cents > stripe_activity.amount_cents)
			   )))`,
		).bind(siteId, id, reference, charge, currency, kind, amount, stripeFee(obj.balance_transaction, currency), kind === 'snapshot' ? observedAt : obj.created,
			observedAt * 10 + (kind !== 'refund' ? 0 : obj.status === 'succeeded' ? 1 : ['failed', 'canceled'].includes(obj.status) ? 2 : 0),
		),
	];
	if (invoice) {
		for (const ref of new Set([reference, charge])) {
			if (ref && ref !== invoice) {
				statements.push(
					db.prepare("INSERT INTO payment_references (site_id, gateway, reference_id, payment_id) VALUES (?, 'stripe', ?, ?) ON CONFLICT DO NOTHING")
						.bind(siteId, ref, invoice),
				);
			}
		}
	}
	await db.batch(statements);
	return true;
}

/** What Stripe has reported as taken back on a charge so far: refunds and lost disputes, or its running total if that is ahead. */
export async function stripeRefundedCents(db: D1Database, siteId: string, reference: string, charge: string): Promise<number> {
	const row = await db.prepare(
		`SELECT MAX(COALESCE(SUM(CASE WHEN kind = 'refund' THEN amount_cents END), 0), COALESCE(MAX(CASE WHEN kind = 'snapshot' THEN amount_cents END), 0)) AS n
		 FROM stripe_activity WHERE site_id = ? AND reference_id = ? AND charge_id = ?`,
	).bind(siteId, reference, charge).first<{ n: number }>();
	return row?.n ?? 0;
}
