/** 四张不可变返佣流水的唯一总账；工资单与返佣页共用。 */
export const ledgerSql = `WITH ledger AS (
  SELECT 'r:' || id AS key, id AS original_commission_id, order_id, employee_id, employee_name,
    currency, received_cents, rate_units, commission_cents, record_type, month, created_at, '' AS target_key
    FROM commission_records WHERE status = '返佣'
  UNION ALL SELECT 'a:' || id, original_commission_id, order_id, employee_id, employee_name,
    currency, received_cents, rate_units, commission_cents, record_type, month, created_at, '' FROM commission_adjustments
  UNION ALL SELECT 'm:' || id, original_commission_id, order_id, employee_id, employee_name,
    currency, received_cents, rate_units, commission_cents, CASE WHEN record_type = '指定返佣' THEN '返佣' ELSE record_type END,
    month, created_at, target_key FROM commission_manual_entries
  UNION ALL SELECT 's:' || a.id, m.original_commission_id, a.order_id, a.employee_id, a.employee_name,
    a.currency, a.received_cents, a.rate_units, a.commission_cents, a.record_type, a.month, a.created_at, ''
    FROM commission_assigned_adjustments a JOIN commission_manual_entries m ON m.id = a.assigned_commission_id
) SELECT l.*, COALESCE(o.customer_name, '订单已删除') AS customer_name,
  r.business_type_name, r.sub_service_name, r.deal_at,
  CASE WHEN l.key LIKE 'a:%' THEN r.month
    WHEN l.key LIKE 's:%' THEN (SELECT m.month FROM commission_assigned_adjustments a
      JOIN commission_manual_entries m ON m.id = a.assigned_commission_id WHERE 's:' || a.id = l.key)
    ELSE l.month END AS exchange_month
  FROM ledger l JOIN commission_records r ON r.id = l.original_commission_id LEFT JOIN orders o ON o.id = l.order_id`;
