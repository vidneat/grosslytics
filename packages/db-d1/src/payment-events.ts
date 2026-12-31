import type { PaymentGateway, PaymentRecord } from '@grosslytics/shared/types';

export const PAYMENT_FIELDS = {
	payment_id: 'paymentId',
	site_id: 'siteId',
	gateway: 'gateway',
	visitor_id: 'visitorId',
	customer_email_hash: 'customerEmailHash',
	customer_email_masked: 'customerEmailMasked',
	plan_name: 'planName',
	gross_amount_cents: 'grossAmountCents',
	fee_amount_cents: 'feeAmountCents',
	net_amount_cents: 'netAmountCents',
	currency: 'currency',
	status: 'status',
	is_renewal: 'isRenewal',
	first_touch_source: 'firstTouchSource',
	last_touch_source: 'lastTouchSource',
	country: 'country',
	city: 'city',
	time_to_convert_hours: 'timeToConvertHours',
	buyer_read_sec: 'buyerReadSec',
	buyer_scroll_pct: 'buyerScrollPct',
	created_at: 'createdAt',
} as const satisfies Record<string, keyof PaymentRecord>;

/** A receipt is committed with the payment/refund, never before it. */
export async function applyPaymentEvent(
	db: D1Database,
	event: {
		id: string;
		siteId: string;
		gateway: PaymentGateway;
		references: string[];
		payment?: PaymentRecord;
		/** Reference-only events link modern Stripe invoices to their PaymentIntent. */
		paymentId?: string;
		refundedAt?: number;
		audit?: { chargedCents: number; feeReported: boolean };
		/** Purchase-date FX rate snapshot locked atomically with the payment row. */
		fxSnapshot?: { reportingCurrency: string; minorRate: number };
	},
): Promise<{ processed: boolean; inserted: boolean; refunded: boolean }> {
	const receipt = `webhook:${event.siteId}:${event.gateway}:${event.id}`;
	const attempt = crypto.randomUUID();
	const payload = JSON.stringify({
		...event,
		payment: event.payment && { ...event.payment, isRenewal: Number(event.payment.isRenewal) },
	});
	const fresh =
		'EXISTS (SELECT 1 FROM processed_messages WHERE message_id = ?2 AND attempt_id = ?3)';
	const site = "json_extract(?1, '$.siteId')";
	const gateway = "json_extract(?1, '$.gateway')";
	const paymentId =
		"COALESCE(json_extract(?1, '$.payment.paymentId'), json_extract(?1, '$.paymentId'))";
	const statements = [
		`INSERT INTO processed_messages (message_id, attempt_id) SELECT ?2, ?3
		 WHERE NOT EXISTS (SELECT 1 FROM webhook_dedup_log WHERE webhook_event_id = json_extract(?1, '$.id') AND site_id = ${site}) ON CONFLICT DO NOTHING`,
		`SELECT ${fresh} AS processed, NOT EXISTS (SELECT 1 FROM payment_records WHERE site_id = ${site} AND gateway = ${gateway} AND payment_id = ${paymentId}) AS inserted`,
	];
	if (event.payment) {
		statements.push(
			`INSERT INTO payment_records (${Object.keys(PAYMENT_FIELDS).join(', ')})
			 SELECT ${Object.values(PAYMENT_FIELDS)
					.map((key) => key === 'createdAt' ? `COALESCE(json_extract(?1, '$.payment.createdAt'), unixepoch())` : `json_extract(?1, '$.payment.${key}')`)
					.join(', ')} WHERE ${fresh}
			 ON CONFLICT (site_id, gateway, payment_id) DO UPDATE SET
			 visitor_id = COALESCE(payment_records.visitor_id, excluded.visitor_id),
			 customer_email_hash = COALESCE(payment_records.customer_email_hash, excluded.customer_email_hash),
			 customer_email_masked = COALESCE(payment_records.customer_email_masked, excluded.customer_email_masked),
			 plan_name = CASE WHEN payment_records.plan_name IS NULL OR payment_records.plan_name IN ('Checkout', 'Subscription') THEN excluded.plan_name ELSE payment_records.plan_name END,
			 first_touch_source = CASE WHEN payment_records.first_touch_source = 'Unattributed' THEN excluded.first_touch_source ELSE payment_records.first_touch_source END,
			 last_touch_source = CASE WHEN payment_records.first_touch_source = 'Unattributed' THEN excluded.last_touch_source ELSE payment_records.last_touch_source END,
			 time_to_convert_hours = CASE WHEN payment_records.first_touch_source = 'Unattributed' THEN excluded.time_to_convert_hours ELSE payment_records.time_to_convert_hours END,
			 buyer_read_sec = MAX(payment_records.buyer_read_sec, excluded.buyer_read_sec), buyer_scroll_pct = MAX(payment_records.buyer_scroll_pct, excluded.buyer_scroll_pct),
			 country = CASE WHEN payment_records.country = 'XX' THEN excluded.country ELSE payment_records.country END,
			 city = COALESCE(payment_records.city, excluded.city)`,
		);
		if (event.audit) statements.push(
			`INSERT INTO payment_audit (site_id, gateway, payment_id, charged_cents, fee_reported)
			 SELECT ${site}, ${gateway}, ${paymentId}, json_extract(?1, '$.audit.chargedCents'), json_extract(?1, '$.audit.feeReported')
			 WHERE ${fresh} ON CONFLICT DO NOTHING`,
		);
		if (event.fxSnapshot) statements.push(
			`INSERT INTO payment_fx_rates (site_id, gateway, payment_id, reporting_currency, minor_fx_rate, captured_at)
			 SELECT ${site}, ${gateway}, ${paymentId}, json_extract(?1, '$.fxSnapshot.reportingCurrency'), json_extract(?1, '$.fxSnapshot.minorRate'), COALESCE(json_extract(?1, '$.payment.createdAt'), unixepoch())
			 WHERE ${fresh} ON CONFLICT DO NOTHING`,
		);
	}
	if (event.payment || event.paymentId) {
		statements.push(`INSERT INTO payment_references (site_id, gateway, reference_id, payment_id)
		 SELECT ${site}, ${gateway}, value, ${paymentId} FROM json_each(?1, '$.references') WHERE ${fresh} ON CONFLICT DO NOTHING`);
	} else {
		statements.push(`INSERT INTO refund_references (site_id, gateway, reference_id, refunded_at)
		 SELECT ${site}, ${gateway}, value, json_extract(?1, '$.refundedAt') FROM json_each(?1, '$.references') WHERE ${fresh} ON CONFLICT DO NOTHING`);
	}
	// Refunds by amount that arrived before this payment.
	if (event.payment) statements.push(
		`INSERT INTO payment_refunds (payment_id, site_id, gateway, refunded_at)
		 SELECT p.payment_id, p.site_id, p.gateway, MAX(pr.refunded_at) FROM payment_records p
		 LEFT JOIN payment_audit a USING (site_id, gateway, payment_id) JOIN payment_partial_refunds pr USING (site_id, gateway, payment_id)
		 WHERE p.site_id = ${site} AND p.gateway = ${gateway} AND p.payment_id = ${paymentId} AND ${fresh}
		 GROUP BY p.payment_id, p.site_id, p.gateway HAVING SUM(pr.amount_cents) >= COALESCE(MAX(a.charged_cents), MAX(p.gross_amount_cents))
		 ON CONFLICT DO NOTHING`,
	);
	statements.push(
		`INSERT INTO payment_refunds (payment_id, site_id, gateway, refunded_at)
		 SELECT p.payment_id, p.site_id, p.gateway, MIN(f.refunded_at) FROM refund_references f
		 LEFT JOIN payment_references r ON r.site_id = f.site_id AND r.gateway = f.gateway AND r.reference_id = f.reference_id
		 JOIN payment_records p ON p.site_id = f.site_id AND p.gateway = f.gateway AND p.payment_id = COALESCE(r.payment_id, f.reference_id)
		 WHERE f.site_id = ${site} AND f.gateway = ${gateway} AND ${fresh}
		 AND (f.reference_id IN (SELECT value FROM json_each(?1, '$.references')) OR r.payment_id = ${paymentId})
		 GROUP BY p.payment_id, p.site_id, p.gateway ON CONFLICT DO NOTHING`,
		`UPDATE payment_records SET status = 'refunded' WHERE site_id = ${site} AND gateway = ${gateway} AND status != 'refunded' AND ${fresh}
		 AND payment_id IN (SELECT payment_id FROM payment_refunds WHERE site_id = ${site} AND gateway = ${gateway})`,
		`SELECT EXISTS (SELECT 1 FROM reported_payments WHERE site_id = ${site} AND gateway = ${gateway}
		 AND payment_id = ${paymentId} AND reported_status = 'refunded') AS refunded WHERE ${fresh}`,
	);
	const results = await db.batch<{ processed: number; inserted: number; refunded: number }>(
		statements.map((sql) => db.prepare(sql).bind(payload, receipt, attempt)),
	);
	return {
		processed: !!results[1]?.results[0]?.processed,
		inserted:
			!!event.payment && !!results[1]?.results[0]?.processed && !!results[1]?.results[0]?.inserted,
		refunded: !!results.at(-1)?.results[0]?.refunded,
	};
}

/** Records a partial refund on any non-Stripe gateway idempotently, even before its payment arrives (then under the first reference), and flips payment status to refunded once cumulative refunds reach charged amount. */
export async function applyPartialRefundEvent(
	db: D1Database,
	event: {
		id: string;
		siteId: string;
		gateway: PaymentGateway;
		refundId: string;
		references: string[];
		amountCents: number;
		refundedAt: number;
	},
): Promise<{ processed: boolean; matched: boolean; fullyRefunded: boolean }> {
	if (!Number.isSafeInteger(event.amountCents) || event.amountCents <= 0 || !event.references.length) {
		return { processed: false, matched: false, fullyRefunded: false };
	}
	const receipt = `webhook:${event.siteId}:${event.gateway}:partial:${event.id}`;
	const attempt = crypto.randomUUID();
	const payload = JSON.stringify(event);
	const fresh = 'EXISTS (SELECT 1 FROM processed_messages WHERE message_id = ?2 AND attempt_id = ?3)';
	const site = "json_extract(?1, '$.siteId')";
	const gateway = "json_extract(?1, '$.gateway')";
	const resolvedPaySql = `(
		SELECT COALESCE(r.payment_id, p.payment_id)
		FROM json_each(?1, '$.references') ref
		LEFT JOIN payment_references r ON r.site_id = ${site} AND r.gateway = ${gateway} AND r.reference_id = ref.value
		LEFT JOIN payment_records p ON p.site_id = ${site} AND p.gateway = ${gateway} AND p.payment_id = COALESCE(r.payment_id, ref.value)
		WHERE p.payment_id IS NOT NULL
		LIMIT 1
	)`;

	const statements = [
		`INSERT INTO processed_messages (message_id, attempt_id) SELECT ?2, ?3 ON CONFLICT DO NOTHING`,
		`SELECT ${fresh} AS processed, ${resolvedPaySql} AS payment_id`,
		`INSERT INTO payment_partial_refunds (site_id, gateway, refund_id, payment_id, amount_cents, refunded_at)
		 SELECT ${site}, ${gateway}, json_extract(?1, '$.refundId'), COALESCE(${resolvedPaySql}, json_extract(?1, '$.references[0]')), json_extract(?1, '$.amountCents'), json_extract(?1, '$.refundedAt')
		 WHERE ${fresh}
		 ON CONFLICT (site_id, gateway, refund_id) DO NOTHING`,
		`INSERT INTO payment_refunds (payment_id, site_id, gateway, refunded_at)
		 SELECT p.payment_id, p.site_id, p.gateway, MAX(pr.refunded_at)
		 FROM payment_records p
		 LEFT JOIN payment_audit a USING (site_id, gateway, payment_id)
		 JOIN payment_partial_refunds pr USING (site_id, gateway, payment_id)
		 WHERE p.site_id = ${site} AND p.gateway = ${gateway} AND p.payment_id = ${resolvedPaySql} AND ${fresh}
		 GROUP BY p.payment_id, p.site_id, p.gateway
		 HAVING SUM(pr.amount_cents) >= COALESCE(MAX(a.charged_cents), MAX(p.gross_amount_cents))
		 ON CONFLICT DO NOTHING`,
		`UPDATE payment_records SET status = 'refunded'
		 WHERE site_id = ${site} AND gateway = ${gateway} AND payment_id = ${resolvedPaySql} AND status != 'refunded' AND ${fresh}
		 AND EXISTS (SELECT 1 FROM payment_refunds r WHERE r.site_id = payment_records.site_id AND r.gateway = payment_records.gateway AND r.payment_id = payment_records.payment_id)`,
		`SELECT EXISTS (
			SELECT 1 FROM reported_payments
			WHERE site_id = ${site} AND gateway = ${gateway} AND payment_id = ${resolvedPaySql} AND reported_status = 'refunded'
		) AS fully_refunded WHERE ${fresh}`,
	];

	const results = await db.batch<{ processed?: number; payment_id?: string | null; fully_refunded?: number }>(
		statements.map((sql) => db.prepare(sql).bind(payload, receipt, attempt)),
	);
	const processed = !!results[1]?.results[0]?.processed;
	const matched = !!results[1]?.results[0]?.payment_id;
	const fullyRefunded = !!results.at(-1)?.results[0]?.fully_refunded;
	return { processed, matched, fullyRefunded };
}

/** Takes back one refund or chargeback written by applyPartialRefundEvent with its refundId as event id, such as a dispute the merchant won. Safe to repeat. */
export async function reverseRefund(db: D1Database, siteId: string, gateway: PaymentGateway, refundId: string): Promise<boolean> {
	const payment = '(SELECT payment_id FROM payment_partial_refunds WHERE site_id = ?1 AND gateway = ?2 AND refund_id = ?3)';
	const results = await db.batch([
		// The payment stays refunded if the provider also reported a full refund, or its other refunds still cover it.
		db.prepare(
			`UPDATE payment_records AS p SET status = 'succeeded'
			 WHERE p.site_id = ?1 AND p.gateway = ?2 AND p.status = 'refunded' AND p.payment_id = ${payment}
			 AND NOT EXISTS (SELECT 1 FROM refund_references f LEFT JOIN payment_references r ON r.site_id = f.site_id AND r.gateway = f.gateway AND r.reference_id = f.reference_id
			   WHERE f.site_id = ?1 AND f.gateway = ?2 AND COALESCE(r.payment_id, f.reference_id) = p.payment_id)
			 AND COALESCE((SELECT SUM(amount_cents) FROM payment_partial_refunds o WHERE o.site_id = ?1 AND o.gateway = ?2 AND o.payment_id = p.payment_id AND o.refund_id != ?3), 0)
			   < COALESCE((SELECT charged_cents FROM payment_audit a WHERE a.site_id = ?1 AND a.gateway = ?2 AND a.payment_id = p.payment_id), p.gross_amount_cents)`,
		).bind(siteId, gateway, refundId),
		db.prepare(
			`DELETE FROM payment_refunds WHERE site_id = ?1 AND gateway = ?2 AND payment_id = ${payment}
			 AND EXISTS (SELECT 1 FROM payment_records p WHERE p.site_id = ?1 AND p.gateway = ?2 AND p.payment_id = payment_refunds.payment_id AND p.status = 'succeeded')`,
		).bind(siteId, gateway, refundId),
		// Forget the receipt too, so losing a later stage of the dispute counts again.
		db.prepare(`DELETE FROM processed_messages WHERE message_id = ?4 AND ${payment} IS NOT NULL`)
			.bind(siteId, gateway, refundId, `webhook:${siteId}:${gateway}:partial:${refundId}`),
		db.prepare('DELETE FROM payment_partial_refunds WHERE site_id = ?1 AND gateway = ?2 AND refund_id = ?3 RETURNING refund_id').bind(siteId, gateway, refundId),
	]);
	return !!results.at(-1)?.results.length;
}
