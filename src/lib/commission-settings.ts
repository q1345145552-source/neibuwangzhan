import { refreshCommissionPayslips } from "./commission-payslips";
import { getDb, logOperation } from "./db";
import { subServices } from "./constants";
import { formatCommissionUnits, type CommissionSettings } from "./commission-settings-values";

type BusinessLine = { id: number; name: string };
type Rate = { business_type_id: number; sub_service_key: string; rate_units: number | null };
type Participant = { id: number; name: string; role: string; status: string; enabled: number | null };

/** 没单独设置过时，普通员工默认开，管理员默认关。设置页与成交检查共用。 */
export function commissionParticipantEnabled(role: string, enabled: number | null | undefined): boolean {
  return enabled == null ? role === "employee" : enabled === 1;
}

export function commissionSubServices(line: BusinessLine): { key: string; label: string }[] {
  return line.name === "待分类" ? [{ key: "storefront-unclassified", label: "待分类（待领取）" }] : subServices[line.id] || [];
}

export function readCommissionSettings(): CommissionSettings {
  const db = getDb();
  const rates = db.prepare("SELECT * FROM commission_rates").all() as Rate[];
  const lookup = new Map(rates.map(r => [`${r.business_type_id}:${r.sub_service_key}`, r.rate_units]));
  const lines = db.prepare("SELECT id, name FROM business_types ORDER BY id").all() as BusinessLine[];
  const months = db.prepare("SELECT month, rate_units FROM commission_monthly_rates ORDER BY month DESC").all() as { month: string; rate_units: number }[];
  // 只保存明确设置过的开关；新账号按当前角色自动取得默认值。
  const participants = db.prepare(`SELECT e.id, e.name, e.role, e.status,
    p.enabled
    FROM employees e LEFT JOIN commission_participants p ON p.employee_id = e.id
    WHERE e.role IN ('admin', 'employee') AND e.status IN ('在职', '试用期', '待离职') ORDER BY e.id`).all() as Participant[];
  return {
    businessLines: lines.map(line => ({ ...line, rate: lookup.get(`${line.id}:`) ?? null,
      subServices: commissionSubServices(line).map(sub => ({ ...sub, rate: lookup.get(`${line.id}:${sub.key}`) ?? null })) })),
    monthlyRates: months.map(m => ({ month: m.month, rate: m.rate_units })),
    participants: participants.map(p => ({ ...p, enabled: commissionParticipantEnabled(p.role, p.enabled) })),
  };
}

/** 调用方在同一事务内写配置；操作记录失败也回滚配置，不能出现无记录的保存。 */
function audit(actor: string, id: string, detail: string, before: string, after: string, field: string) {
  const db = getDb();
  const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const previous = changes();
  logOperation(actor, "保存返佣设置", "commission_setting", id, detail, before, after, field);
  if (changes() === previous) throw new Error("操作记录保存失败");
}

const percent = (rate: number | null) => rate === null ? "未设置" : `${formatCommissionUnits(rate, 2)}%`;

export function saveCommissionRate(actor: string, line: BusinessLine, subKey: string, rate: number | null) {
  const db = getDb();
  db.transaction(() => {
    const old = db.prepare("SELECT rate_units FROM commission_rates WHERE business_type_id = ? AND sub_service_key = ?").get(line.id, subKey) as { rate_units: number | null } | undefined;
    db.prepare(`INSERT INTO commission_rates (business_type_id, sub_service_key, rate_units) VALUES (?, ?, ?)
      ON CONFLICT(business_type_id, sub_service_key) DO UPDATE SET rate_units = excluded.rate_units`).run(line.id, subKey, rate);
    const sub = commissionSubServices(line).find(s => s.key === subKey);
    const label = `${line.name}${sub ? ` / ${sub.label}` : ""}`;
    const parent = db.prepare("SELECT rate_units FROM commission_rates WHERE business_type_id = ? AND sub_service_key = ''").get(line.id) as { rate_units: number | null } | undefined;
    const display = (value: number | null) => value === null && subKey ? `用业务线比例 ${percent(parent?.rate_units ?? null)}` : percent(value);
    audit(actor, `rate:${line.id}:${subKey}`, `返佣比例：${label}`, display(old?.rate_units ?? null), display(rate), "返佣比例");
  })();
}

export function saveCommissionExchange(actor: string, month: string, rate: number) {
  const db = getDb();
  db.transaction(() => {
    const old = db.prepare("SELECT rate_units FROM commission_monthly_rates WHERE month = ?").get(month) as { rate_units: number } | undefined;
    db.prepare(`INSERT INTO commission_monthly_rates (month, rate_units) VALUES (?, ?)
      ON CONFLICT(month) DO UPDATE SET rate_units = excluded.rate_units`).run(month, rate);
    audit(actor, `exchange:${month}`, `每月汇率：${month}，1 元人民币兑换泰铢`, old ? formatCommissionUnits(old.rate_units, 4) : "未设置", formatCommissionUnits(rate, 4), "每月汇率");
    refreshCommissionPayslips(db);
  })();
}

export function saveCommissionParticipant(actor: string, employee: { id: number; name: string; role: string }, enabled: boolean) {
  const db = getDb();
  db.transaction(() => {
    const old = db.prepare("SELECT enabled FROM commission_participants WHERE employee_id = ?").get(employee.id) as { enabled: number } | undefined;
    const before = commissionParticipantEnabled(employee.role, old?.enabled);
    db.prepare(`INSERT INTO commission_participants (employee_id, enabled) VALUES (?, ?)
      ON CONFLICT(employee_id) DO UPDATE SET enabled = excluded.enabled`).run(employee.id, Number(enabled));
    audit(actor, `participant:${employee.id}`, `参与返佣：${employee.name}`, before ? "开" : "关", enabled ? "开" : "关", "参与返佣");
  })();
}
