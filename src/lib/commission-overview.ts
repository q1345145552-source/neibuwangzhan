import { getDb, logOperation } from "./db";
import { readCommissionSettings } from "./commission-settings";
import { parseCommissionUnits } from "./commission-settings-values";
import { commissionCents } from "./commissions";
import { bangkokMonthKey, toThaiDate } from "./time";

export class CommissionInputError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export type CommissionHistory = {
  id: number; employee_id: number; employee_name: string; commission_cents: number;
  actor: string; reason: string; created_at: string;
};
export type CommissionDetail = {
  key: string; original_commission_id: number; order_id: string; employee_id: number; employee_name: string;
  currency: "CNY" | "THB"; received_cents: number; rate_units: number | null; commission_cents: number;
  record_type: "返佣" | "扣回" | "补回" | "手动调整"; month: string; created_at: string; deal_at: string | null;
  customer_name: string; business_type_name: string; sub_service_name: string; target_key: string;
  history: CommissionHistory[]; effective_cents: number; effective_employee_id: number; effective_employee_name: string; version: number;
};
export type CommissionSummary = { employee_id: number; employee_name: string; count: number; cny_cents: number; thb_cents: number; converted_thb_cents: number | null };
export type CommissionReceiptReview = {
  id: number; order_id: string; customer_name: string; currency: string;
  previous_received_cents: number; received_cents: number; rate_units: number; suggested_cents: number; reason: string;
  balances: { employee_id: number; employee_name: string; currency: string; commission_cents: number }[];
};
export type CommissionOverview = ReturnType<typeof readCommissionOverview>;

const ledgerSql = `WITH ledger AS (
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
  r.business_type_name, r.sub_service_name, r.deal_at
  FROM ledger l JOIN commission_records r ON r.id = l.original_commission_id LEFT JOIN orders o ON o.id = l.order_id`;

function historyFor(key: string): CommissionHistory[] {
  return getDb().prepare(`SELECT m.id, m.employee_id, m.employee_name, m.commission_cents, p.actor, p.reason, m.created_at
    FROM commission_manual_entries m JOIN commission_manual_operations p ON p.request_key = m.request_key
    WHERE m.target_key = ? AND m.record_type = '手动调整' ORDER BY m.id`).all(key) as CommissionHistory[];
}
function decorate(row: CommissionDetail): CommissionDetail {
  const history = historyFor(row.record_type === "手动调整" ? row.target_key : row.key);
  const ownHistory = row.record_type === "手动调整" ? [] : history;
  const balances = new Map<number, { amount: number; name: string }>([[row.employee_id, { amount: row.commission_cents, name: row.employee_name }]]);
  for (const h of ownHistory) {
    const old = balances.get(h.employee_id)?.amount ?? 0;
    balances.set(h.employee_id, { amount: old + h.commission_cents, name: h.employee_name });
  }
  const owner = [...balances].find(([, b]) => b.amount !== 0)?.[0] ?? ownHistory.at(-1)?.employee_id ?? row.employee_id;
  return { ...row, history, version: ownHistory.at(-1)?.id ?? 0,
    effective_cents: [...balances.values()].reduce((sum, b) => sum + b.amount, 0),
    effective_employee_id: owner, effective_employee_name: balances.get(owner)?.name ?? row.employee_name };
}

export function commissionQuery(params: URLSearchParams) {
  const month = params.get("month") || bangkokMonthKey();
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new CommissionInputError("请选择有效月份（YYYY-MM）");
  const raw = params.get("employeeId");
  if (raw !== null && !/^[1-9]\d*$/.test(raw)) throw new CommissionInputError("人员无效");
  const employeeId = raw === null ? undefined : Number(raw);
  if (employeeId !== undefined && !Number.isSafeInteger(employeeId)) throw new CommissionInputError("人员无效");
  return { month, employeeId };
}

function convertCny(cents: number, rate: number): number {
  const n = BigInt(cents) * BigInt(rate);
  return Number(n < BigInt(0) ? -((-n + BigInt(5000)) / BigInt(10000)) : (n + BigInt(5000)) / BigInt(10000));
}

export function readCommissionOverview(month = bangkokMonthKey(), employeeId?: number) {
  const db = getDb();
  // 一次读取事务保证导出和页面汇总都来自完整的同一份账本快照。
  return db.transaction(() => {
    const details = (db.prepare(ledgerSql + " WHERE l.month = ?" + (employeeId === undefined ? "" : " AND l.employee_id = ?") + " ORDER BY l.created_at, l.key")
      .all(...(employeeId === undefined ? [month] : [month, employeeId])) as CommissionDetail[]).map(decorate);
    const rate = db.prepare("SELECT rate_units FROM commission_monthly_rates WHERE month = ?").get(month) as { rate_units: number } | undefined;
    const people = new Map<number, CommissionSummary>();
    for (const d of details) {
      const s = people.get(d.employee_id) ?? { employee_id: d.employee_id, employee_name: d.employee_name, count: 0, cny_cents: 0, thb_cents: 0, converted_thb_cents: null };
      s.count++;
      if (d.currency === "CNY") s.cny_cents += d.commission_cents;
      else s.thb_cents += d.commission_cents;
      people.set(d.employee_id, s);
    }
    const summary = [...people.values()].map(s => ({ ...s, converted_thb_cents: rate ? convertCny(s.cny_cents, rate.rate_units) : null }));
    const pending = db.prepare(`SELECT r.id, r.order_id, COALESCE(o.customer_name, '订单已删除') AS customer_name,
      r.received_cents, r.currency, r.reason FROM commission_records r LEFT JOIN orders o ON o.id = r.order_id
      WHERE r.status = '待处理' AND NOT EXISTS (SELECT 1 FROM commission_pending_resolutions p WHERE p.order_id = r.order_id)
      ORDER BY r.created_at, r.id`).all() as { id: number; order_id: string; customer_name: string; received_cents: number; currency: string; reason: string }[];
    const participants = readCommissionSettings().participants.filter(p => p.enabled).map(p => ({ id: p.id, name: p.name }));
    const manualReviews = (db.prepare(`SELECT r.*, COALESCE(o.customer_name, '订单已删除') AS customer_name
      FROM commission_receipt_reviews r LEFT JOIN orders o ON o.id = r.order_id
      WHERE NOT EXISTS (SELECT 1 FROM commission_receipt_review_resolutions s WHERE s.review_id = r.id)
      ORDER BY r.id`).all() as CommissionReceiptReview[]).map(r => ({ ...r,
        // 跨所有月份、所有人员汇总，保留归属转移后合计为零的人。
        balances: db.prepare(`SELECT employee_id, employee_name, currency, SUM(commission_cents) AS commission_cents
          FROM (${ledgerSql}) WHERE order_id = ? GROUP BY employee_id, employee_name, currency ORDER BY employee_id, currency`)
          .all(r.order_id) as CommissionReceiptReview["balances"],
      }));
    const filterPeople = db.prepare(`SELECT DISTINCT employee_id AS id, employee_name AS name FROM (${ledgerSql}) ORDER BY employee_name, employee_id`).all() as { id: number; name: string }[];
    return { month, exchange_rate_units: rate?.rate_units ?? null, summary, details, pending, manualReviews, participants, filterPeople };
  })();
}

function audit(actor: string, target: string, reason: string, entries: unknown) {
  const db = getDb();
  const before = (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  logOperation(actor, "返佣人工处置", "commission", target, reason, "", JSON.stringify(entries), "返佣");
  if ((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n === before) throw new Error("返佣操作记录保存失败");
}

/** 严格十进制金额（含负数以支持扣回），空白/指数/文字均拒绝。 */
export function parseCommissionAmount(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const raw = String(value), negative = raw.startsWith("-");
  const amount = parseCommissionUnits(negative ? raw.slice(1) : raw, 2, 1000000000000);
  return amount === undefined ? undefined : negative ? -amount : amount;
}

export function mutateCommission(body: Record<string, unknown>, actor: string, now = Date.now()) {
  const db = getDb();
  const { kind, requestKey } = body;
  if (typeof requestKey !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestKey)) throw new CommissionInputError("请刷新页面后重试（请求标识无效）");
  if (!["assign", "decline", "amount", "transfer", "resolve-review"].includes(String(kind))) throw new CommissionInputError("操作无效");
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (kind !== "assign" && !reason) throw new CommissionInputError("必须填写原因");
  if (reason.length > 2000) throw new CommissionInputError("原因不能超过 2000 字");
  const fingerprint = JSON.stringify([actor, kind, body.pendingId ?? null, body.targetKey ?? null, body.employeeId ?? null, body.rate ?? null, body.amount ?? null, body.version ?? null, reason,
    ...(kind === "resolve-review" ? [body.reviewId ?? null] : [])]);
  return db.transaction(() => {
    const replay = db.prepare("SELECT fingerprint FROM commission_manual_operations WHERE request_key = ?").get(requestKey) as { fingerprint: string } | undefined;
    if (replay) {
      if (replay.fingerprint !== fingerprint) throw new CommissionInputError("请求标识已用于其他操作，请刷新后重试", 409);
      return { ok: true, repeated: true };
    }
    const at = new Date(now).toISOString(), month = toThaiDate(at).slice(0, 7);
    const saveOperation = () => db.prepare("INSERT INTO commission_manual_operations VALUES (?, ?, ?, ?, ?)").run(requestKey, fingerprint, actor, reason || "管理员指定返佣", at);
    function participant() {
      const p = readCommissionSettings().participants.find(p => p.id === body.employeeId && p.enabled);
      if (!p) throw new CommissionInputError("只能选择在职、试用期或待离职且已开启参与返佣的人员");
      return p;
    }
    const insert = db.prepare(`INSERT INTO commission_manual_entries(original_commission_id, order_id, target_key, request_key,
      employee_id, employee_name, currency, received_cents, rate_units, commission_cents, record_type, month, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    if (kind === "resolve-review") {
      if (!Number.isSafeInteger(body.reviewId)) throw new CommissionInputError("人工核对记录无效");
      const review = db.prepare("SELECT * FROM commission_receipt_reviews WHERE id = ?").get(body.reviewId) as CommissionReceiptReview | undefined;
      if (!review) throw new CommissionInputError("找不到人工核对记录", 404);
      if (db.prepare("SELECT 1 FROM commission_receipt_review_resolutions WHERE review_id = ?").get(body.reviewId)) throw new CommissionInputError("这条人工核对已经处理过，请刷新", 409);
      saveOperation();
      db.prepare("INSERT INTO commission_receipt_review_resolutions VALUES (?, ?, ?, ?, ?)").run(body.reviewId, requestKey, reason, actor, at);
      audit(actor, review.order_id, reason, { kind, reviewId: review.id, previous_received_cents: review.previous_received_cents, received_cents: review.received_cents });
    } else if (kind === "assign" || kind === "decline") {
      if (!Number.isSafeInteger(body.pendingId)) throw new CommissionInputError("待处理记录无效");
      const pending = db.prepare("SELECT * FROM commission_records WHERE id = ? AND status = '待处理'").get(body.pendingId) as CommissionDetail | undefined;
      if (!pending) throw new CommissionInputError("找不到待处理记录", 404);
      if (db.prepare("SELECT 1 FROM commission_pending_resolutions WHERE order_id = ?").get(pending.order_id)) throw new CommissionInputError("这条待处理已经处理过，请刷新", 409);
      let assignment;
      if (kind === "assign") {
        const p = participant(), rate = parseCommissionUnits(body.rate, 2, 10000);
        if (rate === undefined || rate <= 0) throw new CommissionInputError("比例要大于 0、不超过 100，最多两位小数；不返佣请选确认不返");
        const amount = commissionCents(pending.received_cents, rate);
        if (!amount) throw new CommissionInputError("返佣金额四舍五入到分为 0，请选确认不返");
        assignment = { p, rate, amount };
      }
      saveOperation();
      db.prepare("INSERT INTO commission_pending_resolutions VALUES (?, ?, ?, ?, ?, ?)").run(pending.order_id, kind === "assign" ? "指定" : "不返", requestKey, reason || "管理员指定返佣", actor, at);
      if (assignment) insert.run(body.pendingId, pending.order_id, `r:${body.pendingId}`, requestKey, assignment.p.id, assignment.p.name, pending.currency, pending.received_cents, assignment.rate, assignment.amount, "指定返佣", month, at);
      audit(actor, pending.order_id, reason || "管理员指定返佣", { kind, assignment });
    } else {
      if (typeof body.targetKey !== "string" || !/^[rams]:[1-9]\d*$/.test(body.targetKey)) throw new CommissionInputError("返佣记录无效");
      const raw = db.prepare(ledgerSql + " WHERE l.key = ?").get(body.targetKey) as CommissionDetail | undefined;
      if (!raw || raw.record_type === "手动调整") throw new CommissionInputError("只能调整返佣、扣回或补回", 404);
      const target = decorate(raw);
      if (!Number.isSafeInteger(body.version) || body.version !== target.version) throw new CommissionInputError("这笔记录已被调整，请刷新后重试", 409);
      const entries: { id: number; name: string; amount: number }[] = [];
      if (kind === "amount") {
        const amount = parseCommissionAmount(body.amount);
        if (amount === undefined) throw new CommissionInputError("金额必须是数字，最多两位小数");
        if (amount === target.effective_cents) throw new CommissionInputError("金额相同，不需要调整");
        entries.push({ id: target.effective_employee_id, name: target.effective_employee_name, amount: amount - target.effective_cents });
      } else {
        const p = participant();
        if (p.id === target.effective_employee_id) throw new CommissionInputError("还是原来的人，不需要调整");
        if (target.effective_cents === 0) throw new CommissionInputError("当前金额为 0，不需要调整");
        entries.push({ id: target.effective_employee_id, name: target.effective_employee_name, amount: -target.effective_cents }, { id: p.id, name: p.name, amount: target.effective_cents });
      }
      saveOperation();
      for (const e of entries) insert.run(target.original_commission_id, target.order_id, target.key, requestKey, e.id, e.name, target.currency, target.received_cents, target.rate_units, e.amount, "手动调整", month, at);
      audit(actor, target.order_id, reason, { target: target.key, entries });
    }
    return { ok: true, repeated: false };
  }).immediate();
}
