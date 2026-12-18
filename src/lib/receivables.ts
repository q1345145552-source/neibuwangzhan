import type Database from "better-sqlite3";
import { clientBillingBySource, orderClientBilling } from "./client-billing";
import { orderNumberInfo } from "./order-display-no";

/**
 * 尾款没收齐提醒（第41轮）。只读算账，唯一的写入是管理员的「已收齐/不用再收」标记（只增不删）。
 *
 * 收齐 = 这张单所有已核对（paid）的收入里，币种和订单相同的加起来 ≥ 订单总金额。
 * 待核对的不算已收；币种和订单不一样的收入不算进去，标「币种不一致」；
 * 订单总金额是 0 或没填的、不是「已完成」的（含客户取消）一律不管。金额全部按「分」的整数算。
 * 和订单列表「办完没收齐」筛选（orders-list.tsx unpaidDone）同口径：商城单（source_system='commerce'）的钱看商城账单，不管；
 * 客户站来的单客户站账单标了已付（payment.client_billing === 'paid'，同一份数据 src/lib/client-billing.ts）算收齐。
 * 唯一差别：列表把「金额没填但有已核对收入」算收到，这里金额没填的直接不管。
 *
 * 新和老按完成时间分：完成时间来自 order_completions（订单状态变成已完成时由触发器记下）。
 * 完成日期（曼谷）在 RECEIVABLE_REMIND_FROM 当天或之后的 = 新订单：完成满 RECEIVABLE_REMIND_DAYS 天还没收齐，进老板今日；
 * 在这之前完成的、或者拿不到完成时间的（这一轮上线前就已完成的单都没有记录）= 老订单：进财务页「待核对收款」清单。
 */
export const RECEIVABLE_REMIND_FROM = "2026-12-20";
export const RECEIVABLE_REMIND_DAYS = 7;
export const SETTLEMENT_KINDS = ["已收齐", "不用再收"] as const;
export type SettlementKind = (typeof SETTLEMENT_KINDS)[number];
export type Currency = "CNY" | "THB";

export interface ReceivableOrder {
  order_id: string;
  customer_name: string;
  business: string;
  currency: Currency;
  /** 应收、已收（已核对、同币种）、还差，单位：分 */
  total_cents: number;
  received_cents: number;
  missing_cents: number;
  /** 同币种还在待核对的（不算已收，给人看的） */
  waiting_cents: number;
  /** 有币种和订单不一样的收入记录（不算已收），要人工看 */
  currency_mismatch: boolean;
  /** 不同币种那几笔的合计（分），按币种分开 */
  other_currency_cents: Partial<Record<Currency, number>>;
  /** 有可靠完成时间才有：UTC 时间、曼谷日期、完成了几天（曼谷日历天数） */
  completed_at: string | null;
  completed_date: string | null;
  days_completed: number | null;
  is_new: boolean;
  href: string;
}

export interface ReceivableSettlement {
  id: number; order_id: string; customer_name: string; kind: SettlementKind; reason: string; actor_name: string; created_at: string;
}

export class ReceivableError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

const BANGKOK_MS = 7 * 3600 * 1000;
const cents = (yuan: unknown) => Math.round(Number(yuan || 0) * 100);
const currencyOf = (raw: unknown): Currency => (raw === "THB" ? "THB" : "CNY");

/** UTC 时间（ISO 或 'YYYY-MM-DD HH:MM:SS'）→ 曼谷日期 */
export function bangkokDateOf(utc: string | Date): string {
  // 不用 instanceof Date：测试里会把全局 Date 换成子类
  const ms = typeof utc !== "string" ? utc.getTime()
    : new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(utc) ? utc : utc.replace(" ", "T") + "Z").getTime();
  return new Date(ms + BANGKOK_MS).toISOString().slice(0, 10);
}
const dayDiff = (from: string, to: string) => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);

/**
 * 所有「已完成、金额填了、没收齐、没被管理员标记过」的订单，带新老分类。
 * scope 是列表 SQL 条件（别名 o），员工用 orderMoneyScope 限定只看自己能看钱的单。
 */
export function unpaidCompletedOrders(db: Database.Database, now = new Date(), scope: { clause: string; params: unknown[] } = { clause: "1 = 1", params: [] }): ReceivableOrder[] {
  const today = bangkokDateOf(now);
  const orders = db.prepare(`SELECT o.id, COALESCE(o.customer_name,'') customer_name, COALESCE(bt.name,'') business, o.currency, o.total_amount, c.completed_at
    FROM orders o LEFT JOIN business_types bt ON bt.id = o.business_type_id LEFT JOIN order_completions c ON c.order_id = o.id
    WHERE o.status = '已完成' AND COALESCE(o.total_amount, 0) > 0 AND COALESCE(o.source_system, '') <> 'commerce'
      AND NOT EXISTS (SELECT 1 FROM receivable_settlements s WHERE s.order_id = o.id)
      AND ${scope.clause}
    ORDER BY o.id`).all(...scope.params) as { id: string; customer_name: string; business: string; currency: string | null; total_amount: number; completed_at: string | null }[];
  if (!orders.length) return [];
  const incomes = new Map<string, { amount: number; currency: string | null; status: string }[]>();
  for (const f of db.prepare(`SELECT f.order_id, f.amount, f.currency, f.status FROM finances f JOIN orders o ON o.id = f.order_id
      WHERE f.type = 'income' AND o.status = '已完成'`).all() as { order_id: string; amount: number; currency: string | null; status: string }[]) {
    const list = incomes.get(f.order_id) ?? [];
    list.push(f);
    incomes.set(f.order_id, list);
  }
  const numbers = orderNumberInfo(db), billing = clientBillingBySource(db);
  const out: ReceivableOrder[] = [];
  for (const o of orders) {
    const total = cents(o.total_amount);
    if (total <= 0) continue;
    if (orderClientBilling(numbers, billing, o.id) === "paid") continue;
    const currency = currencyOf(o.currency);
    let received = 0, waiting = 0;
    const other: Partial<Record<Currency, number>> = {};
    for (const f of incomes.get(o.id) ?? []) {
      const fc = currencyOf(f.currency);
      const isPaid = f.status === "paid";
      const isWaiting = f.status === "待核对" || f.status === "pending";
      if (fc !== currency) {
        // 老板核对为「未到账」的不是钱，不算币种不一致
        if (isPaid || isWaiting) other[fc] = (other[fc] ?? 0) + cents(f.amount);
        continue;
      }
      if (isPaid) received += cents(f.amount);
      else if (isWaiting) waiting += cents(f.amount);
    }
    if (received >= total) continue;
    const completedDate = o.completed_at ? bangkokDateOf(o.completed_at) : null;
    const isNew = completedDate !== null && completedDate >= RECEIVABLE_REMIND_FROM;
    out.push({
      order_id: o.id, customer_name: o.customer_name, business: o.business, currency,
      total_cents: total, received_cents: received, missing_cents: total - received, waiting_cents: waiting,
      currency_mismatch: Object.keys(other).length > 0, other_currency_cents: other,
      completed_at: o.completed_at, completed_date: completedDate,
      days_completed: completedDate ? dayDiff(completedDate, today) : null,
      is_new: isNew, href: `/orders/${encodeURIComponent(o.id)}`,
    });
  }
  return out;
}

/** 老板今日：新订单完成满 7 天还没收齐的，完成得最久的排前面。 */
export function bossReceivableReminders(db: Database.Database, now = new Date()): ReceivableOrder[] {
  return unpaidCompletedOrders(db, now)
    .filter(o => o.is_new && (o.days_completed ?? 0) >= RECEIVABLE_REMIND_DAYS)
    .sort((a, b) => (b.days_completed ?? 0) - (a.days_completed ?? 0) || a.order_id.localeCompare(b.order_id));
}

/** 财务页「待核对收款」：上线前完成（或没有完成时间）的老订单 + 顶部合计（人民币、泰铢分开）+ 标记记录。 */
export function legacyReceivables(db: Database.Database, now = new Date(), scope: { clause: string; params: unknown[] } = { clause: "1 = 1", params: [] }) {
  const items = unpaidCompletedOrders(db, now, scope).filter(o => !o.is_new)
    .sort((a, b) => b.missing_cents - a.missing_cents || a.order_id.localeCompare(b.order_id));
  const missing: Record<Currency, number> = { CNY: 0, THB: 0 };
  const count: Record<Currency, number> = { CNY: 0, THB: 0 };
  for (const o of items) { missing[o.currency] += o.missing_cents; count[o.currency]++; }
  const settlements = db.prepare(`SELECT s.id, s.order_id, COALESCE(o.customer_name,'') customer_name, s.kind, s.reason, s.actor_name, s.created_at
    FROM receivable_settlements s LEFT JOIN orders o ON o.id = s.order_id
    WHERE ${scope.clause}
    ORDER BY s.id DESC`).all(...scope.params) as ReceivableSettlement[];
  return {
    remind_from: RECEIVABLE_REMIND_FROM,
    summary: { total: items.length, missing_cents: missing, count, currency_mismatch: items.filter(o => o.currency_mismatch).length },
    items, settlements,
  };
}

/** 管理员标记：调用方负责管理员校验。只认还在清单里的老订单；原因必填；只追加一条记录。 */
export function settleReceivable(db: Database.Database, actor: { id: number | null; name: string }, input: { order_id?: unknown; kind?: unknown; reason?: unknown }, now = new Date()): ReceivableSettlement {
  const orderId = typeof input.order_id === "string" ? input.order_id.trim() : "";
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  const kind = input.kind === undefined ? "已收齐" : input.kind;
  if (!orderId) throw new ReceivableError("缺订单号", 400);
  if (!SETTLEMENT_KINDS.includes(kind as SettlementKind)) throw new ReceivableError("只能标「已收齐」或「不用再收」", 400);
  if (!reason) throw new ReceivableError("请写上原因（比如：客户已经转账，收据在哪里）", 400);
  if (reason.length > 500) throw new ReceivableError("原因太长了，500 字以内", 400);
  return db.transaction(() => {
    const listed = unpaidCompletedOrders(db, now, { clause: "o.id = ?", params: [orderId] }).find(o => o.order_id === orderId);
    if (!listed || listed.is_new) throw new ReceivableError("这张单不在「待核对收款」清单里（可能已经收齐、已经标记过，或者是新完成的单），请刷新看看", 409);
    const id = Number(db.prepare("INSERT INTO receivable_settlements(order_id, kind, reason, actor_id, actor_name, created_at) VALUES (?,?,?,?,?,?)")
      .run(orderId, kind, reason, actor.id, actor.name, now.toISOString()).lastInsertRowid);
    return db.prepare(`SELECT s.id, s.order_id, COALESCE(o.customer_name,'') customer_name, s.kind, s.reason, s.actor_name, s.created_at
      FROM receivable_settlements s LEFT JOIN orders o ON o.id = s.order_id WHERE s.id = ?`).get(id) as ReceivableSettlement;
  }).immediate();
}
