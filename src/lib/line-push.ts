import type Database from "better-sqlite3";
import { bossToday, currentOrderSteps, splitNames, STUCK_DAYS } from "./boss-today";
import { recurringTaskPendingCounts } from "./recurring-tasks";
import { boundStaff, lineConfig, lineReady, pushLine, setLineSetting, type LineConfig } from "./line";

/**
 * LINE 定时推送（2026-11 老板定）。全部按曼谷时间、只在工作日（周一到周六，跳过 thai_holidays）：
 * 1. 08:30 老板早报：给已绑定的管理员推一条“老板今日”摘要 + 链接。
 * 2. 08:30 员工早上待办：我负责的订单步骤（超过 7 天没动的标出来）+ 我的未完成待办。没事就不推。
 * 3. 17:30 员工下班提醒：今天还没交日报 / 今天没打卡的，一人一条。请假的不推。
 * 4. 派活即时通知：每分钟扫通知表里新的「待办指派 / 工单指派」，推给被派的人（系统自动派的补交日报不推）。
 * 每人每类每天最多一条（reminder_log 去重）；定时类发送失败会在下一分钟重试，一天最多试 3 次；派活通知只发一次。
 * 错过时间窗（服务器那段时间没开）就不补发，免得半夜收到早报。
 */

export const SCHEDULE = {
  morning: { from: 8 * 60 + 30, until: 12 * 60 },   // 08:30–12:00
  evening: { from: 17 * 60 + 30, until: 21 * 60 },  // 17:30–21:00
} as const;
const MAX_TRIES = 3;
const LIST_LIMIT = 5;
const CURSOR_KEY = "line_notify_cursor";

export function bangkokClock(now: number): { date: string; minutes: number; weekday: number } {
  const local = new Date(now + 7 * 3_600_000);
  return { date: local.toISOString().slice(0, 10), minutes: local.getUTCHours() * 60 + local.getUTCMinutes(), weekday: local.getUTCDay() };
}
export function isWorkday(db: Database.Database, date: string): boolean {
  if (new Date(date + "T00:00:00Z").getUTCDay() === 0) return false;
  try { return !db.prepare("SELECT 1 FROM thai_holidays WHERE date=?").get(date); } catch { return true; }
}
function inWindow(minutes: number, w: { from: number; until: number }) { return minutes >= w.from && minutes < w.until; }
const md = (date: string) => { const [, m, d] = date.split("-").map(Number); return `${m}/${d}`; };
const cut = (text: string, n = 60) => { const t = text.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };

// ── 消息内容（纯函数，方便测试） ──────────────────────────────────────────
export function bossMorningText(d: ReturnType<typeof bossToday>, appUrl: string): string | null {
  const left = d.stuck_orders.filter(o => o.assignee_left).length;
  const stuck = d.stuck_orders.length + d.stuck_issues.length;
  const lines = [
    d.decisions.length ? `· 等你拍板：${d.decisions.length} 件` : "",
    stuck ? `· 卡住的事：${stuck} 件${left ? `（${left} 个订单负责人已离职/没人管）` : ""}` : "",
    d.raised_problems.length ? `· 员工提的问题：${d.raised_problems.length} 条` : "",
    d.completed_todos.length ? `· 员工办完待你确认：${d.completed_todos.length} 条` : "",
    d.misses.length ? `· ${md(d.last_workday)} 没做到：${d.misses.map(m => `${m.name}（${[m.no_attendance && "没打卡", m.no_report && "没交日报"].filter(Boolean).join("、")}）`).join("，")}` : "",
    d.recurring_misses?.total ? `· 上一个工作日固定任务没做：${d.recurring_misses.people.length} 人，共 ${d.recurring_misses.total} 条` : "",
  ].filter(Boolean);
  if (!lines.length && !d.escalations.length) return `早上好，「老板今日」今天没有要你处理的事 👍\n${appUrl}/boss-today`;
  if (!lines.length) return `⚠️ 超时没人管：${d.escalations.length} 件\n打开处理 👉 ${appUrl}/boss-today`;
  return `${d.escalations.length ? `⚠️ 超时没人管：${d.escalations.length} 件\n` : ""}早上好，「老板今日」有这些事：\n${lines.join("\n")}\n\n打开处理 👉 ${appUrl}/boss-today`;
}

export interface MyStep { business: string; customer_name: string; step_name: string; idle_days: number; status: string }
export function employeeMorningText(name: string, steps: MyStep[], todos: { content: string; days: number }[], appUrl: string): string | null {
  if (!steps.length && !todos.length) return null;
  const slow = steps.filter(s => s.idle_days >= STUCK_DAYS || s.status === "阻塞");
  const out = [`สวัสดีตอนเช้า ${name} ☀️ งานของคุณวันนี้\n早上好，今天你的事：`];
  if (steps.length) {
    out.push(`\n📋 ขั้นตอนงานที่รับผิดชอบ / 我负责的步骤：${steps.length}${slow.length ? `（⚠️ ${slow.length} ไม่คืบหน้าเกิน ${STUCK_DAYS} วัน / 超过 ${STUCK_DAYS} 天没动）` : ""}`);
    for (const s of [...steps].sort((a, b) => b.idle_days - a.idle_days).slice(0, LIST_LIMIT)) {
      out.push(`${s.idle_days >= STUCK_DAYS || s.status === "阻塞" ? "⚠️" : "·"} ${cut(`${s.business || "-"} · ${s.customer_name}`, 40)}\n   ${cut(s.step_name, 50)}（${s.idle_days} วัน/天）`);
    }
    if (steps.length > LIST_LIMIT) out.push(`… และอีก ${steps.length - LIST_LIMIT} / 还有 ${steps.length - LIST_LIMIT} 个`);
  }
  if (todos.length) {
    out.push(`\n✅ To-do ที่ยังไม่เสร็จ / 未完成待办：${todos.length}`);
    for (const t of todos.slice(0, LIST_LIMIT)) out.push(`· ${cut(t.content)}${t.days >= 7 ? `（${t.days} วัน/天）` : ""}`);
    if (todos.length > LIST_LIMIT) out.push(`… และอีก ${todos.length - LIST_LIMIT} / 还有 ${todos.length - LIST_LIMIT} 条`);
  }
  out.push(`\n👉 ${appUrl}/`);
  return out.join("\n");
}

export function employeeEveningText(name: string, noReport: boolean, noCheckIn: boolean, appUrl: string, recurringPending = 0): string | null {
  if (!noReport && !noCheckIn && !recurringPending) return null;
  const items = [
    noCheckIn ? "· วันนี้ยังไม่ได้ลงเวลาเข้างาน / 今天还没打卡" : "",
    noReport ? "· ยังไม่ได้ส่งรายงานประจำวัน / 还没交今天的日报" : "",
    recurringPending ? `· ยังมีงานประจำที่ยังไม่เสร็จ ${recurringPending} รายการ / 还有 ${recurringPending} 条固定任务没做` : "",
  ].filter(Boolean);
  return `${name} ก่อนเลิกงานอย่าลืมนะคะ 🙏\n下班前提醒：\n${items.join("\n")}\n\n👉 ${appUrl}${noReport ? "/work-reports" : noCheckIn ? "/internal" : "/my-today"}`;
}

// ── 发送（带去重与重试上限） ──────────────────────────────────────────────
function alreadyDone(db: Database.Database, kind: string, ref: string) {
  return !!db.prepare("SELECT 1 FROM reminder_log WHERE kind=? AND ref=?").get(kind, ref);
}
function triesToday(db: Database.Database, kind: string, employeeId: number) {
  return (db.prepare("SELECT COUNT(*) n FROM line_push_log WHERE kind=? AND employee_id=? AND ok=0 AND created_at >= datetime('now','-1 day')").get(kind, employeeId) as { n: number }).n;
}
/** 定时类（早报/下班）失败会在下一分钟重试，每人每类一天最多 3 次；派活通知只发一次，不重试也不受这个上限影响。 */
async function sendOnce(db: Database.Database, cfg: LineConfig, to: { id: number; userId: string }, kind: string, ref: string, text: string, retryCap = true) {
  if (alreadyDone(db, kind, ref) || (retryCap && triesToday(db, kind, to.id) >= MAX_TRIES)) return false;
  const result = await pushLine(db, cfg, to, kind, text);
  if (result.ok) db.prepare("INSERT OR IGNORE INTO reminder_log(kind,ref) VALUES (?,?)").run(kind, ref);
  else console.error(`[line] ${kind} 推送失败（${ref}）:`, result.error);
  return result.ok;
}

function onLeave(db: Database.Database, name: string, date: string) {
  return !!db.prepare("SELECT 1 FROM leave_requests WHERE employee_name=? AND status IN ('待审批','已通过') AND start_date<=? AND end_date>=?").get(name, date, date);
}

export async function runBossMorning(db: Database.Database, cfg: LineConfig, date: string, now = new Date()) {
  let sent = 0;
  for (const [name, to] of boundStaff(db)) {
    if (to.role !== "admin") continue;
    const ref = `${date}:${to.id}`;
    if (alreadyDone(db, "line_boss_morning", ref)) continue;
    const text = bossMorningText(bossToday(db, name, date, now), cfg.appUrl);
    if (text && await sendOnce(db, cfg, to, "line_boss_morning", ref, text)) sent++;
  }
  return sent;
}

export async function runEmployeeMorning(db: Database.Database, cfg: LineConfig, date: string) {
  const staff = [...boundStaff(db)].filter(([, to]) => to.role === "employee");
  if (!staff.length) return 0;
  const steps = currentOrderSteps(db);
  let sent = 0;
  for (const [name, to] of staff) {
    const ref = `${date}:${to.id}`;
    if (alreadyDone(db, "line_staff_morning", ref) || onLeave(db, name, date)) continue;
    const lower = name.toLowerCase();
    const mine = steps.filter(s => splitNames(s.assignee).some(n => n.toLowerCase() === lower))
      .map(s => ({ business: s.business, customer_name: s.customer_name, step_name: s.step_name, idle_days: s.idle_days, status: s.step_status }));
    const todos = db.prepare(`SELECT content, CAST(julianday('now')-julianday(created_at) AS INTEGER) days FROM todos
      WHERE assignee=? AND status='未完成' ORDER BY CASE priority WHEN '紧急' THEN 0 ELSE 1 END, created_at`).all(name) as { content: string; days: number }[];
    const text = employeeMorningText(name, mine, todos, cfg.appUrl);
    if (text && await sendOnce(db, cfg, to, "line_staff_morning", ref, text)) sent++;
  }
  return sent;
}

export async function runEmployeeEvening(db: Database.Database, cfg: LineConfig, date: string) {
  const pending = recurringTaskPendingCounts(db, date);
  let sent = 0;
  for (const [name, to] of boundStaff(db)) {
    if (to.role !== "employee") continue;
    const ref = `${date}:${to.id}`;
    if (alreadyDone(db, "line_staff_evening", ref) || onLeave(db, name, date)) continue;
    const noReport = !db.prepare("SELECT 1 FROM work_reports WHERE employee_name=? AND report_date=? AND status='已提交'").get(name, date);
    const noCheckIn = !db.prepare("SELECT 1 FROM attendance WHERE employee_name=? AND date=? AND COALESCE(check_in,'')<>''").get(name, date);
    const text = employeeEveningText(name, noReport, noCheckIn, cfg.appUrl, pending.get(to.id) ?? 0);
    if (text && await sendOnce(db, cfg, to, "line_staff_evening", ref, text)) sent++;
  }
  return sent;
}

/** 派活即时通知：沿着通知表 id 往后扫；没开 LINE 时只挪游标，打开后不会把历史通知一股脑推出去。 */
export async function runAssignmentPush(db: Database.Database, cfg: LineConfig) {
  const max = (db.prepare("SELECT COALESCE(MAX(id),0) m FROM notifications").get() as { m: number }).m;
  const raw = (db.prepare("SELECT value FROM system_settings WHERE key=?").get(CURSOR_KEY) as { value: string } | undefined)?.value;
  if (!lineReady(cfg) || raw === undefined || raw === "") { setLineSetting(db, CURSOR_KEY, String(max)); return 0; }
  const rows = db.prepare(`SELECT id, type, recipient, related_id, related_type FROM notifications
    WHERE id > ? AND type IN ('待办指派','工单指派') AND created_at >= datetime('now','-1 hour') ORDER BY id LIMIT 50`).all(Number(raw)) as {
      id: number; type: string; recipient: string; related_id: string; related_type: string;
    }[];
  const staff = boundStaff(db);
  let sent = 0;
  for (const n of rows) {
    const to = staff.get(n.recipient);
    let text: string | null = null;
    if (to && n.related_type === "todo") {
      const t = db.prepare("SELECT id, content, created_by, COALESCE(source_type,'') source_type FROM todos WHERE id=?").get(Number(n.related_id)) as { id: number; content: string; created_by: string; source_type: string } | undefined;
      if (t && t.created_by && t.created_by !== "系统" && t.created_by !== n.recipient && t.source_type !== "work_report") {
        text = `📌 งานใหม่จาก ${t.created_by} / ${t.created_by} 给你派了待办：\n${cut(t.content, 300)}\n\n👉 ${cfg.appUrl}/todos?todo=${t.id}`;
      }
    } else if (to && n.related_type === "issue") {
      const i = db.prepare("SELECT id, COALESCE(ticket_number,'') ticket_number, description, COALESCE(created_by,'') created_by FROM issue_tickets WHERE id=?").get(Number(n.related_id)) as { id: number; ticket_number: string; description: string; created_by: string } | undefined;
      if (i && i.created_by !== n.recipient) {
        text = `🎫 ทิกเก็ตใหม่ / 新工单 ${i.ticket_number}${i.created_by ? `（${i.created_by}）` : ""}：\n${cut(i.description, 300)}\n\n👉 ${cfg.appUrl}/issues?open=${i.id}`;
      }
    }
    if (to && text && await sendOnce(db, cfg, to, "line_assign", `notification:${n.id}`, text, false)) sent++;
    setLineSetting(db, CURSOR_KEY, String(n.id));
  }
  // 中间没有要推的类型时，直接挪到最新，下次少扫
  if (rows.length < 50) setLineSetting(db, CURSOR_KEY, String(max));
  return sent;
}

/** 每分钟由提醒时钟调用一次 */
export async function runLineTick(db: Database.Database, now = Date.now()) {
  const cfg = lineConfig(db);
  await runAssignmentPush(db, cfg);
  if (!lineReady(cfg)) return;
  const { date, minutes } = bangkokClock(now);
  if (!isWorkday(db, date)) return;
  if (inWindow(minutes, SCHEDULE.morning)) {
    await runBossMorning(db, cfg, date, new Date(now));
    await runEmployeeMorning(db, cfg, date);
  }
  if (inWindow(minutes, SCHEDULE.evening)) await runEmployeeEvening(db, cfg, date);
}
