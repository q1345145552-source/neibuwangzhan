import { refreshCommissionPayslips } from "./commission-payslips";
import { getDb, logOperation } from "./db";
import { commissionParticipantEnabled, commissionSubServices } from "./commission-settings";
import { parseCommissionUnits } from "./commission-settings-values";
import { sourceOrderOf } from "./delivery-sync";
import { bangkokDayRange, toThaiDate } from "./time";

const START_AT = Date.parse(bangkokDayRange("2026-12-01").start.replace(" ", "T") + "Z");
type Order = {
  id: string; business_type_id: number; business_type_name: string; sub_service_type: string | null;
  responsible_person: string | null; total_amount: number; currency: "CNY" | "THB"; source_system: string | null;
};
type Receipt = { id: number; amount: number; currency: string; verify_at: string; created_at: string };
type Employee = { id: number; name: string; role: string; status: string; enabled: number | null };
type Deal = { at: number | null; eventAt: number; cents: number; currency: string; owner: string; ownerKnown: boolean; mismatch: boolean; beforeStart?: boolean };
type OriginalCommission = {
  id: number; order_id: string; employee_id: number; employee_name: string; currency: string;
  rate_units: number; received_cents: number; commission_cents: number; assigned?: number;
};

/** 成交检查与员工预计返佣共用负责人分隔、空白和大小写规则。 */
export function commissionOwnerNames(value: string | null): string[] {
  return (value ?? "").split(/[\/、,，]/).map(n => n.trim().toLowerCase()).filter(Boolean);
}

/** SQLite 无后缀时间也是 UTC；不能依赖服务器所在时区。 */
function utcMillis(value: string): number {
  const normalized = value.replace(" ", "T");
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : normalized + "Z");
}

/** 所有乘法和四舍五入均在整数分上完成，避免 3333.33 * 3% 的浮点误差。 */
export function commissionCents(receivedCents: number, rateUnits: number): number {
  return Number((BigInt(receivedCents) * BigInt(rateUnits) + BigInt(5000)) / BigInt(10000));
}

/** 每张订单原始结果永远只生成一次；立即事务在读订单前就取写锁，兼容多个进程。 */
export function runCommissionCheck(now = Date.now(), actor = "系统"): { commissions: number; pending: number } {
  if (!Number.isFinite(now)) throw new Error("检查时间无效");
  const db = getDb();
  return db.transaction(() => {
    const checkedAt = new Date(now).toISOString();
    const result = { commissions: 0, pending: 0 };
    const employees = db.prepare(`SELECT e.id, e.name, e.role, e.status, p.enabled FROM employees e
      LEFT JOIN commission_participants p ON p.employee_id = e.id WHERE e.role IN ('employee', 'admin')`).all() as Employee[];
    const rates = new Map((db.prepare("SELECT business_type_id, sub_service_key, rate_units FROM commission_rates").all() as
      { business_type_id: number; sub_service_key: string; rate_units: number | null }[])
      .map(r => [`${r.business_type_id}:${r.sub_service_key}`, r.rate_units]));
    const orders = db.prepare(`SELECT o.id, o.business_type_id, b.name AS business_type_name, o.sub_service_type,
      o.responsible_person, o.total_amount, o.currency, o.source_system
      FROM orders o JOIN business_types b ON b.id = o.business_type_id
      WHERE o.status != '客户取消' AND NOT EXISTS (SELECT 1 FROM commission_observations c WHERE c.order_id = o.id)
      AND NOT EXISTS (SELECT 1 FROM commission_records c WHERE c.order_id = o.id) ORDER BY o.id`).all() as Order[];
    const observe = db.prepare(`INSERT OR IGNORE INTO commission_observations(order_id, deal_at, first_checked_at, outcome, reason) VALUES (?, ?, ?, ?, ?)`);
    const record = db.prepare(`INSERT OR IGNORE INTO commission_records(order_id, employee_id, employee_name, responsible_person,
      business_type_id, business_type_name, sub_service_key, sub_service_name, currency, received_cents,
      rate_units, commission_cents, deal_at, month, status, reason, created_at)
      VALUES (@orderId, @employeeId, @employeeName, @owner, @lineId, @lineName, @subKey, @subName, @currency, @received,
      @rate, @amount, @dealAt, @month, @status, @reason, @createdAt)`);

    function receiptOwner(receipt: Receipt, order: Order): string | undefined {
      const snapshot = db.prepare(`SELECT responsible_person FROM commission_receipt_owners
        WHERE finance_id = ? AND order_id = ? AND verify_at = ? ORDER BY id DESC LIMIT 1`)
        .get(receipt.id, order.id, receipt.verify_at) as { responsible_person: string } | undefined;
      return snapshot?.responsible_person;
    }

    function internalReceipts(orderId: string) {
      // 老板于 2026-12-02 改定：到账资格仍看核对结果，成交顺序和时间改看收款录入时间。
      const receipts = (db.prepare(`SELECT id, amount, currency, verify_at, created_at FROM finances
        WHERE order_id = ? AND type = 'income' AND status = 'paid' ORDER BY julianday(created_at), id`).all(orderId) as Receipt[])
        .map(r => ({ ...r, at: utcMillis(r.created_at), cents: parseCommissionUnits(r.amount, 2, Number.MAX_SAFE_INTEGER) }));
      // 损坏的历史时间/金额不猜测，留下日志，修复源数据后下一轮可重新判断。
      if (receipts.some(r => !Number.isFinite(r.at) || r.cents === undefined)) {
        console.error(`[commissions] 订单 ${orderId} 的已到账收入时间或金额无效，跳过本次返佣计算`);
        return null;
      }
      return receipts;
    }

    function internalDeal(order: Order): Deal | null {
      const total = parseCommissionUnits(order.total_amount, 2, Number.MAX_SAFE_INTEGER);
      if (total === undefined || total <= 0) return null;
      const receipts = internalReceipts(order.id);
      if (!receipts) return null;
      let received = BigInt(0);
      let completing: (typeof receipts)[number] | undefined;
      const mismatches = receipts.filter(r => r.at <= now && r.currency !== order.currency);
      for (const receipt of receipts) {
        if (receipt.at > now || receipt.currency !== order.currency) continue;
        received += BigInt(receipt.cents!);
        if (!completing && received >= BigInt(total)) completing = receipt;
      }
      if (!completing && !mismatches.length) return null;
      const event = completing ?? mismatches.find(r => r.at >= START_AT) ?? mismatches[0];
      const owner = receiptOwner(event, order);
      // 负责人仍取核对到账时快照；即使有快照，录入后有可能改负责人的记录也须人工确认。
      // 上线前已到账的单没有快照，仅在没有此类记录时信任当前负责人。
      const ownerKnown = !db.prepare(`SELECT 1 FROM audit_logs
        WHERE target_type = 'order' AND target_id = ? AND julianday(created_at) > julianday(?)
        AND (action = '待分类改派' OR (action = '修改订单' AND instr(detail, 'responsible_person') > 0)) LIMIT 1`)
        .get(order.id, event.created_at);
      return {
        at: completing?.at ?? null, eventAt: event.at,
        cents: received >= BigInt(total) ? total : Number(received), currency: order.currency,
        owner: owner ?? order.responsible_person ?? "", ownerKnown, mismatch: mismatches.length > 0,
      };
    }

    function storefrontDeal(order: Order): Deal | null {
      const source = sourceOrderOf(db, order.id);
      if (!source) return null;
      const bill = db.prepare("SELECT net_cents, currency, financial_json, updated_at FROM sync_orders WHERE source_order_no = ?")
        .get(source) as { net_cents: number; currency: string; financial_json: string; updated_at: string } | undefined;
      if (!bill) return null;
      let financial: { billingStatus?: string } | null;
      try { financial = JSON.parse(bill.financial_json); } catch { return null; }
      if (financial?.billingStatus !== "paid" || !Number.isSafeInteger(bill.net_cents) || bill.net_cents < 0) return null;
      return { at: now, eventAt: now, cents: bill.net_cents, currency: bill.currency, owner: order.responsible_person ?? "", ownerKnown: true, mismatch: false,
        beforeStart: utcMillis(bill.updated_at) < START_AT };
    }

    for (const order of orders) {
      const deal = order.source_system === "storefront" ? storefrontDeal(order) : !order.source_system ? internalDeal(order) : null;
      if (!deal) continue;
      const dealAt = deal.at === null ? null : new Date(deal.at).toISOString();
      const subKey = order.sub_service_type || "";
      const rate = rates.get(`${order.business_type_id}:${subKey}`) ?? rates.get(`${order.business_type_id}:`) ?? null;
      const amount = rate === null ? null : commissionCents(deal.cents, rate);
      const excluded = deal.beforeStart || deal.eventAt < START_AT ? "成交时间早于返佣启用时间" : rate === 0 ? "比例为 0，不返佣"
        : deal.at !== null && (deal.cents === 0 || amount === 0) ? "返佣金额四舍五入到分为 0" : "";
      if (excluded) {
        // 只有实际成交才永久排除旧单；早于启用日的异币种部分收款不等于已成交。
        if (deal.at !== null || deal.eventAt >= START_AT) observe.run(order.id, dealAt, checkedAt, "不返佣", excluded);
        continue;
      }

      const reasons: string[] = [];
      if (!deal.ownerKnown) reasons.push("成交后订单负责人可能被修改过，请确认返佣对象");
      if (deal.mismatch) reasons.push("收款币种和订单不同");
      if (rate === null) reasons.push("业务线和子服务都还没设比例");
      const owners = commissionOwnerNames(deal.owner);
      let employee: Employee | undefined;
      if (!owners.length) reasons.push("负责人为空");
      else if (owners.length > 1) reasons.push("负责人写了不止一个人");
      else {
        const matches = employees.filter(e => e.name.trim().toLowerCase() === owners[0].toLowerCase());
        if (!matches.length) reasons.push("负责人在员工名单里找不到");
        else if (matches.length > 1) reasons.push("负责人在员工名单里对应不止一个人");
        else {
          employee = matches[0];
          if (["离职", "停薪留职"].includes(employee.status)) reasons.push(`负责人已${employee.status}`);
          if (!commissionParticipantEnabled(employee.role, employee.enabled)) reasons.push("负责人的参与返佣开关是关的");
        }
      }
      const status = reasons.length ? "待处理" : "返佣";
      const reason = reasons.join("；");
      if (!observe.run(order.id, dealAt, checkedAt, status, reason).changes) continue;
      const sub = commissionSubServices({ id: order.business_type_id, name: order.business_type_name }).find(s => s.key === subKey);
      const entry = {
        orderId: order.id, employeeId: deal.ownerKnown ? employee?.id ?? null : null,
        employeeName: deal.ownerKnown ? employee?.name ?? "" : "", owner: deal.owner,
        lineId: order.business_type_id, lineName: order.business_type_name, subKey, subName: sub?.label ?? subKey,
        currency: deal.currency, received: deal.cents, rate, amount, dealAt,
        month: dealAt ? toThaiDate(dealAt).slice(0, 7) : null, status, reason, createdAt: checkedAt,
      };
      if (!record.run(entry).changes) throw new Error(`订单 ${order.id} 返佣记录冲突`);
      const before = (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
      logOperation(actor, status === "返佣" ? "自动记返佣" : "返佣待处理", "commission", order.id, reason || "检查到新成交订单", "", JSON.stringify(entry), "成交返佣");
      if ((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n === before) throw new Error("返佣操作记录保存失败");
      if (status === "返佣") result.commissions++;
      else result.pending++;
    }

    // 原始返佣和管理员指定返佣一起核对；有过手动调整的单改为人工核对。
    const originals = db.prepare(`SELECT id, order_id, employee_id, employee_name, currency,
        rate_units, received_cents, commission_cents, 0 AS assigned
      FROM commission_records WHERE status = '返佣'
      UNION ALL SELECT id, order_id, employee_id, employee_name, currency,
        rate_units, received_cents, commission_cents, 1 AS assigned
      FROM commission_manual_entries WHERE record_type = '指定返佣' ORDER BY id`).all() as OriginalCommission[];
    const adjustment = db.prepare(`INSERT INTO commission_adjustments(original_commission_id, sequence, order_id,
      employee_id, employee_name, currency, rate_units, received_cents, commission_cents, record_type, month, created_at)
      VALUES (@originalId, @sequence, @orderId, @employeeId, @employeeName, @currency, @rate,
        @received, @amount, @type, @month, @createdAt)`);
    const assignedAdjustment = db.prepare(`INSERT INTO commission_assigned_adjustments(assigned_commission_id, sequence, order_id,
      employee_id, employee_name, currency, rate_units, received_cents, commission_cents, record_type, month, created_at)
      VALUES (@originalId, @sequence, @orderId, @employeeId, @employeeName, @currency, @rate,
        @received, @amount, @type, @month, @createdAt)`);
    for (const original of originals) {
      const order = db.prepare("SELECT id, status, total_amount, source_system FROM orders WHERE id = ?")
        .get(original.order_id) as { id: string; status: string; total_amount: number; source_system: string | null } | undefined;
      let received: number;
      // 删除订单等同作废；按原记录单号扣回，推单改号会同步更新原记录单号。
      if (!order || order.status === "客户取消") received = 0;
      else if (order.source_system === "storefront") {
        const source = sourceOrderOf(db, order.id);
        const bill = source ? db.prepare("SELECT net_cents, currency, financial_json FROM sync_orders WHERE source_order_no = ?")
          .get(source) as { net_cents: number; currency: string; financial_json: string } | undefined : undefined;
        if (!bill) continue;
        let financial: { billingStatus?: string } | null;
        try { financial = JSON.parse(bill.financial_json); } catch { continue; }
        if (financial?.billingStatus !== "paid") received = 0;
        else {
          // 损坏金额或改成异币种的账单不猜汇率，修复源数据后再检查。
          if (bill.currency !== original.currency || !Number.isSafeInteger(bill.net_cents) || bill.net_cents < 0) continue;
          received = bill.net_cents;
        }
      } else if (!order.source_system) {
        const total = parseCommissionUnits(order.total_amount, 2, Number.MAX_SAFE_INTEGER);
        const receipts = internalReceipts(order.id);
        if (total === undefined || !receipts) continue;
        const sum = receipts.filter(r => r.at <= now && r.currency === original.currency)
          .reduce((sum, r) => sum + BigInt(r.cents!), BigInt(0));
        received = sum >= BigInt(total) ? total : Number(sum);
      } else continue;

      if (db.prepare("SELECT 1 FROM commission_manual_entries WHERE order_id = ? AND record_type = '手动调整' LIMIT 1").get(original.order_id)) {
        const lastReview = db.prepare("SELECT sequence, received_cents FROM commission_receipt_reviews WHERE order_id = ? ORDER BY sequence DESC LIMIT 1")
          .get(original.order_id) as { sequence: number; received_cents: number } | undefined;
        // 第一次人工核对从最后一次自动变动的实收开始，之后逐次比较已观察到的实收。
        // 处理结果只关闭条目，不重置这个基准；回到曾经出现过的数也算一次新变化。
        const lastAuto = lastReview ? undefined : db.prepare(`SELECT received_cents FROM ${original.assigned
          ? "commission_assigned_adjustments WHERE assigned_commission_id" : "commission_adjustments WHERE original_commission_id"} = ? ORDER BY sequence DESC LIMIT 1`)
          .get(original.id) as { received_cents: number } | undefined;
        const previous = lastReview?.received_cents ?? lastAuto?.received_cents ?? original.received_cents;
        if (received !== previous) {
          db.prepare(`INSERT INTO commission_receipt_reviews(order_id, sequence, currency, previous_received_cents,
            received_cents, rate_units, suggested_cents, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(original.order_id, (lastReview?.sequence ?? 0) + 1, original.currency, previous, received,
              original.rate_units, commissionCents(received, original.rate_units) - commissionCents(previous, original.rate_units),
              "这单手动调整过，实收变了，请手动处理", checkedAt);
          result.pending++;
        }
        continue;
      }

      // 目标合计先舍入到分，再与已有合计相减；补回最多恢复成交时的返佣。
      const target = commissionCents(Math.min(received, original.received_cents), original.rate_units);
      const ledger = db.prepare(`SELECT COALESCE(SUM(commission_cents), 0) AS amount, COUNT(*) AS count
        FROM ${original.assigned ? "commission_assigned_adjustments WHERE assigned_commission_id" : "commission_adjustments WHERE original_commission_id"} = ?`).get(original.id) as { amount: number; count: number };
      const amount = target - original.commission_cents - ledger.amount;
      if (amount === 0) continue;
      const entry = {
        originalId: original.id, sequence: ledger.count + 1, orderId: original.order_id,
        employeeId: original.employee_id, employeeName: original.employee_name,
        currency: original.currency, rate: original.rate_units, received, amount,
        type: amount < 0 ? "扣回" : "补回", month: toThaiDate(checkedAt).slice(0, 7), createdAt: checkedAt,
      };
      (original.assigned ? assignedAdjustment : adjustment).run(entry);
      const before = (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
      logOperation(actor, `自动${entry.type}返佣`, "commission", original.order_id, "检查到实收变化", "", JSON.stringify(entry), "返佣变动");
      if ((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n === before) throw new Error("返佣操作记录保存失败");
    }
    refreshCommissionPayslips(db);
    return result;
  }).immediate();
}
