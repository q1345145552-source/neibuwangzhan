import { customerOrderSummary, customerOrderProjection } from "@/lib/order-entry-access";
import { orderAccessScope } from "@/lib/order-access";
import { publishBossSubmission } from "@/lib/boss-submissions";
import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { validateEnums } from "@/lib/enums";
import { readJson } from "@/lib/req";
import { getDb, logOperation } from "@/lib/db";
import { WITHDRAWAL_REVIEW_TITLES } from "@/lib/notification-types";

// Helper: apply status auto-flow rules
function insertPointsRecord(db: any, employeeName: string, points: number, reason: string, ruleKey: string, refId?: string) {
  db.prepare(
    "INSERT INTO points_records (employee_name, points, reason, rule_key, ref_type, ref_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(employeeName, points, reason, ruleKey, "customer", refId || "", "system");
}

/**
 * 客户状态自动流转。
 *
 * 两个已修的坑：
 * 1. 规则会连锁跳级：一个"跟进中"、但订单是半年前的客户，会在同一次调用里被规则1
 *    改成"已合作"，紧接着被规则3 改成"沉睡"——销售刚认领就看到客户沉睡。
 *    现在规则3 增加 `updated_at` 早于 3 个月的条件，刚被改动过的记录不会立刻沉睡。
 * 2. 会覆盖手动改的状态：管理员手动改回"跟进中"，下次刷新列表又被打回去。
 *    现在 status_locked = 1 的记录一律跳过（PATCH 手动改状态时会置位）。
 */
function applyAutoFlow(db: any) {
  // 跟进中 + 最近 3 个月内有成交订单 → 已合作（太早的旧订单不算，避免激活旧客户被立刻打回）
  db.exec(`
    UPDATE customers SET status = '已合作', updated_at = datetime('now')
    WHERE status = '跟进中'
    AND COALESCE(status_locked, 0) = 0
    AND company_name IN (SELECT DISTINCT customer_name FROM orders WHERE created_at >= datetime('now', '-3 months'))
  `);

  // 跟进中 + 1个月没写跟进日志 → 沉睡
  // updated_at 条件很关键：刚被认领/激活的客户还没来得及写跟进日志，
  // 没有这个条件的话下次刷新列表就会立刻被打回沉睡（激活操作等于白做）
  db.exec(`
    UPDATE customers SET status = '沉睡', updated_at = datetime('now')
    WHERE status = '跟进中'
    AND COALESCE(status_locked, 0) = 0
    AND updated_at < datetime('now', '-1 month')
    AND id NOT IN (
      SELECT DISTINCT customer_id FROM customer_follow_ups
      WHERE created_at >= datetime('now', '-1 month')
    )
  `);

  // 已合作 + 3个月没新订单 → 沉睡
  // updated_at 条件用于避免"刚由规则1 升级上来就立刻被判沉睡"的连锁跳级
  db.exec(`
    UPDATE customers SET status = '沉睡', updated_at = datetime('now')
    WHERE status = '已合作'
    AND COALESCE(status_locked, 0) = 0
    AND updated_at < datetime('now', '-3 months')
    AND company_name NOT IN (
      SELECT DISTINCT customer_name FROM orders
      WHERE created_at >= datetime('now', '-3 months')
    )
  `);
}

// GET /api/customers — list all customers, with optional search & status filter
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  if (auth.role === "client") return NextResponse.json({ error: "无权限" }, { status: 403 });

  const url = new URL(req.url);
  const search = url.searchParams.get("search") || "";
  const status = url.searchParams.get("status") || "";
  const needMoreContact = url.searchParams.get("need_more_contact") || "";
  const action = url.searchParams.get("action") || "";

  const db = getDb();

  // Template download
  if (action === "template") {
    const csvHeaders = "公司名称,行业,联系人,联系方式,合作意愿度,需求标签,合作状态,成交总额";
    const csvExample = "示例科技有限公司,电商,张三,zhangsan888,高,\"VAT,商标\",潜在,0";
    const BOM = "\ufeff";
    const NL = "\n";
    const csv = BOM + csvHeaders + NL + csvExample + NL;
    const encoded = new TextEncoder().encode(csv);
    return new NextResponse(encoded, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": "attachment; filename*=UTF-8''%E5%AE%A2%E6%88%B7%E5%AF%BC%E5%85%A5%E6%A8%A1%E6%9D%BF.csv",
      },
    });
  }

  // Dashboard stats
  if (action === "dashboard") {
    const stats = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM customers WHERE status = '潜在') as potential,
        (SELECT COUNT(*) FROM customers WHERE status = '跟进中') as following,
        (SELECT COUNT(*) FROM customers WHERE status = '已合作') as cooperated,
        (SELECT COUNT(*) FROM customers WHERE status = '沉睡') as dormant,
        (SELECT COUNT(*) FROM customers WHERE created_at >= datetime('now','-1 month')) as new_this_month
    `).get() as any;

    // Follow-up alerts: 跟进中 customers with stale follow-ups
    const alerts = db.prepare(`
      SELECT c.id, c.company_name, c.claimed_by,
        (SELECT MAX(created_at) FROM customer_follow_ups WHERE customer_id = c.id) as last_follow_up
      FROM customers c
      WHERE c.status = '跟进中'
        AND c.id NOT IN (SELECT DISTINCT customer_id FROM customer_follow_ups WHERE created_at >= datetime('now','-7 days'))
      ORDER BY last_follow_up ASC NULLS FIRST
    `).all() as any[];

    // Add color coding in the API response
    const now = new Date();
    const alertsWithLevel = alerts.map((a: any) => {
      const lastDate = a.last_follow_up ? new Date(a.last_follow_up) : null;
      let level = 'yellow'; // 7-14 days
      if (!lastDate || (now.getTime() - lastDate.getTime()) > 14 * 86400000) level = 'red';
      return { ...a, level, last_follow_up: a.last_follow_up || null };
    });

    // Dormant analysis: split by deal history
    const access = orderAccessScope(db, auth);
    const dormantWithDeals = db.prepare(`
      SELECT COUNT(*) as count FROM customers c
      WHERE c.status = '沉睡' AND c.company_name IN (SELECT DISTINCT o.customer_name FROM orders o WHERE ${access.clause})
    `).get(...access.params) as { count: number };
    const dormantNoDeals = db.prepare(`
      SELECT COUNT(*) as count FROM customers c
      WHERE c.status = '沉睡' AND c.company_name NOT IN (SELECT DISTINCT o.customer_name FROM orders o WHERE ${access.clause})
    `).get(...access.params) as { count: number };

    return NextResponse.json({
      ...stats,
      alerts: alertsWithLevel,
      dormant_with_deals: dormantWithDeals.count,
      dormant_no_deals: dormantNoDeals.count,
    });
  }

  // My customer points
  if (action === "my_points") {
    const name = auth.name || "";
    const total = db.prepare("SELECT COALESCE(SUM(points), 0) as total FROM points_records WHERE employee_name = ? AND rule_key IN ('customer_followup','customer_claim','customer_activate','customer_upgrade','customer_deal') AND status != '已撤销'").get(name) as { total: number };
    return NextResponse.json({ employee_name: name, total_customer_points: total.total });
  }

  // 本人记录在客户自动流转之前返回，不开放管理员审核列表。
  if (action === "my_withdrawals") {
    if (!auth.name?.trim()) return NextResponse.json({ error: "无权限" }, { status: 403 });
    const rows = db.prepare("SELECT * FROM point_withdrawals WHERE employee_name = ? ORDER BY created_at DESC, id DESC").all(auth.name);
    return NextResponse.json(rows, { headers: { "Cache-Control": "private, no-store" } });
  }

  // Admin: pending withdrawals
  if (action === "withdrawals") {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可查看提现审核记录" }, { status: 403 });
    const rows = db.prepare("SELECT * FROM point_withdrawals ORDER BY CASE WHEN status = '待审核' THEN 0 ELSE 1 END, created_at DESC").all();
    return NextResponse.json(rows);
  }

  // VAT import: get vat_customers not yet in customers pool
  if (action === "vat-importable") {
    const rows = db.prepare(`
      SELECT vc.* FROM vat_customers vc
      WHERE vc.company_name NOT IN (SELECT company_name FROM customers)
      ORDER BY vc.company_name
    `).all();
    return NextResponse.json(rows);
  }

  // Apply auto-flow before listing
  // 注意：这是一次"读接口里的写操作"，失败不应该让整个列表 500
  try { applyAutoFlow(db); } catch (e) { console.error("[客户自动流转] 执行失败:", e); }

  const summary = customerOrderSummary(db, auth);
  let sql = `SELECT c.*, ${summary.select} FROM customers c`;
  const conditions: string[] = [];
  const params: string[] = [...summary.params];

  if (search) {
    conditions.push("(c.company_name LIKE ? OR c.handler_name LIKE ?)");
    params.push(`%${search}%`, `%${search}%`);
  }
  if (status) {
    conditions.push("c.status = ?");
    params.push(status);
  }
  if (needMoreContact === "1") {
    conditions.push("c.need_more_contact = 1");
  }

  // 员工只能看到未认领的客户 + 自己认领的客户
  if (auth.role !== "admin") {
    const name = auth.name || "";
    conditions.push("(c.claimed_by = '' OR c.claimed_by IS NULL OR c.claimed_by = ?)");
    params.push(name);
  }

  if (conditions.length) sql += " WHERE " + conditions.join(" AND ");
  sql += " ORDER BY c.updated_at DESC";

  const rows = db.prepare(sql).all(...params);
  return NextResponse.json(rows);
}

// POST /api/customers
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  if (auth.role === "client") return NextResponse.json({ error: "无权限" }, { status: 403 });

  const body = await readJson(req);

  // === Special actions ===

  // Batch import from CSV
  if (body.action === "batch_import") {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
    const { csv_text } = body;
    if (!csv_text?.trim()) return NextResponse.json({ error: "请上传CSV文件内容" }, { status: 400 });

    const lines = csv_text.trim().split(/\r?\n/);
    if (lines.length < 2) return NextResponse.json({ error: "CSV文件为空或只有表头" }, { status: 400 });

    // Parse header
    const headerLine = lines[0].replace(/^\uFEFF/, "");
    const headers = headerLine.split(",").map((h: string) => h.trim());

    // Map header names to db fields
    const fieldMap: Record<string, string> = {
      "公司名称": "company_name",
      "行业": "industry",
      "联系人": "handler_name",
      "联系方式": "handler_wechat",
      "合作意愿度": "willingness",
      "需求标签": "demand_tags",
      "合作状态": "status",
      "成交总额": "total_deal_amount",
    };

    const db = getDb();
    const errors: string[] = [];
    let successCount = 0;

    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO customers (company_name, industry, handler_name, handler_wechat, willingness, demand_tags, status, total_deal_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Parse CSV lines (handling quoted fields)
    const parseCsvLine = (line: string): string[] => {
      const result: string[] = [];
      let current = "";
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') { inQuotes = !inQuotes; continue; }
        if (ch === "," && !inQuotes) { result.push(current.trim()); current = ""; }
        else { current += ch; }
      }
      result.push(current.trim());
      return result;
    };

    for (let i = 1; i < lines.length; i++) {
      const lineNum = i + 1; // 1-based row number for error messages
      const raw = lines[i].trim();
      if (!raw) continue;

      const values = parseCsvLine(raw);
      if (values.length !== headers.length) {
        errors.push(`第${lineNum}行: 列数不匹配（期望${headers.length}列，实际${values.length}列）`);
        continue;
      }

      const row: Record<string, string> = {};
      for (let j = 0; j < headers.length; j++) {
        row[headers[j]] = values[j];
      }

      // Validate required: company_name
      if (!row["公司名称"]?.trim()) {
        errors.push(`第${lineNum}行: 公司名称为必填`);
        continue;
      }

      // Check duplicate
      const exists = db.prepare("SELECT id FROM customers WHERE company_name = ?").get(row["公司名称"].trim());
      if (exists) {
        errors.push(`第${lineNum}行: 公司「${row["公司名称"].trim()}」已存在`);
        continue;
      }

      // Insert
      const status = row["合作状态"]?.trim() || "潜在";
      const amount = parseFloat(row["成交总额"] || "0") || 0;

      const result = insertStmt.run(
        row["公司名称"].trim(),
        row["行业"] || "",
        row["联系人"] || "",
        row["联系方式"] || "",
        row["合作意愿度"] || "",
        row["需求标签"] || "",
        status,
        amount
      );

      if (result.changes > 0) {
        successCount++;
      } else {
        errors.push(`第${lineNum}行: 导入失败（可能公司名称重复）`);
      }
    }

    return NextResponse.json({ success: true, imported: successCount, errors });
  }

  // Batch reassign
  if (body.action === "batch_reassign") {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
    const { ids, new_claimed_by } = body;
    if (!ids || !Array.isArray(ids) || !ids.length) return NextResponse.json({ error: "请选择要转移的客户" }, { status: 400 });
    if (!new_claimed_by?.trim()) return NextResponse.json({ error: "请指定目标员工" }, { status: 400 });
    const db = getDb();
    const result = db.transaction(() => {
      let count = 0;
      for (const id of ids) {
        const r = db.prepare("UPDATE customers SET claimed_by = ?, updated_at = datetime('now') WHERE id = ?").run(new_claimed_by.trim(), id);
        count += r.changes;
      }
      return count;
    })() as number;
    return NextResponse.json({ success: true, count: result });
  }


  // Follow-up: add follow-up log + points
  if (body.action === "follow_up") {
    const { customer_id, content, next_contact_at, images } = body;
    if (!customer_id) return NextResponse.json({ error: "缺少客户 ID" }, { status: 400 });
    if (!content?.trim()) return NextResponse.json({ error: "请填写跟进内容" }, { status: 400 });
    const db = getDb();
    let imgUrls: string[] = [];
    if (Array.isArray(images)) {
      imgUrls = images.map((u: unknown) => String(u).trim()).filter(Boolean);
    }
    db.prepare("INSERT INTO customer_follow_ups (customer_id, employee_name, content, images, next_contact_at) VALUES (?, ?, ?, ?, ?)").run(customer_id, auth.name!, content.trim(), JSON.stringify([...new Set(imgUrls)]), next_contact_at || "");
    insertPointsRecord(db, auth.name!, 2, `跟进客户 #${customer_id}`, "customer_followup", String(customer_id));
    return NextResponse.json({ success: true });
  }

  // Withdraw request
  if (body.action === "withdraw_request") {
    const { amount } = body;
    if (!amount || amount <= 0) return NextResponse.json({ error: "请输入有效积分" }, { status: 400 });
    const db = getDb();
    const total = db.prepare("SELECT COALESCE(SUM(points), 0) as total FROM points_records WHERE employee_name = ? AND rule_key IN ('customer_followup','customer_claim','customer_activate','customer_upgrade','customer_deal') AND status != '已撤销'").get(auth.name!) as { total: number };
    if (total.total < amount) return NextResponse.json({ error: `积分不足，当前销售积分: ${total.total}` }, { status: 400 });
    db.transaction(() => {
      const saved = db.prepare("INSERT INTO point_withdrawals (employee_name, amount) VALUES (?, ?)").run(auth.name!, amount);
      publishBossSubmission(db, "withdrawal", Number(saved.lastInsertRowid), auth.name, `提交了 ${amount} 积分的提现申请`);
    })();
    return NextResponse.json({ success: true, message: "提现申请已提交，等待管理员审核" });
  }

  // Admin: review withdrawal
  if (body.action === "withdraw_review") {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可审核" }, { status: 403 });
    const { withdrawal_id, approve, note } = body;
    if (!withdrawal_id) return NextResponse.json({ error: "缺少提现申请 ID" }, { status: 400 });
    const db = getDb();
    return db.transaction(() => {
      const w = db.prepare("SELECT * FROM point_withdrawals WHERE id = ?").get(withdrawal_id) as any;
      if (!w) return NextResponse.json({ error: "申请不存在" }, { status: 404 });
      if (w.status !== "待审核") return NextResponse.json({ error: "该申请已处理" }, { status: 400 });
      if (typeof w.employee_name !== "string" || !w.employee_name.trim()) return NextResponse.json({ error: "提现申请人信息无效" }, { status: 409 });
      const status = approve ? "已通过" : "已驳回";
      const changed = db.prepare("UPDATE point_withdrawals SET status = ?, reviewed_by = ?, review_note = ?, reviewed_at = datetime('now') WHERE id = ? AND status = '待审核'").run(status, auth.name!, note || "", withdrawal_id);
      if (changed.changes !== 1) return NextResponse.json({ error: "申请状态已变化，请刷新后重试" }, { status: 409 });
      if (approve) {
        // Deduct from points（保留原扣分内容与规则，不改变额度计算）
        db.prepare("INSERT INTO points_records (employee_name, points, reason, rule_key, ref_type, created_by) VALUES (?, ?, ?, 'withdrawal', 'customer', 'system')").run(w.employee_name, -w.amount, `积分提现 -${w.amount} 分（管理员审核通过）`);
      }
      const saved = db.prepare("SELECT * FROM point_withdrawals WHERE id = ?").get(withdrawal_id) as any;
      if (!saved) throw new Error("提现审核结果保存失败，请重试");
      const reviewNote = String(saved.review_note || "").trim() ? saved.review_note : "未填写审核意见";
      db.prepare("INSERT INTO notifications (type, title, body, recipient, related_id, related_type) VALUES (?, ?, ?, ?, ?, ?)").run(
        "", approve ? WITHDRAWAL_REVIEW_TITLES[0] : WITHDRAWAL_REVIEW_TITLES[1],
        `${auth.name}审核了你的 ${saved.amount} 积分提现申请 #${saved.id}。\n审批结果：${saved.status}\n审核意见：${reviewNote}${approve ? "\n本通知仅表示审批通过，付款和到账情况需另行确认。" : ""}`,
        saved.employee_name, String(saved.id), "withdrawal_review"
      );
      return NextResponse.json({ success: true });
    }).immediate();
  }

  // Claim: claim a 潜在 customer
  if (body.action === "claim") {
    const { id } = body;
    if (!id) return NextResponse.json({ error: "缺少客户 ID" }, { status: 400 });
    const db = getDb();
    const c = db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as any;
    if (!c) return NextResponse.json({ error: "客户不存在" }, { status: 404 });
    if (c.status !== "潜在") return NextResponse.json({ error: "只能认领潜在客户" }, { status: 400 });
    if (c.claimed_by && c.claimed_by.trim()) return NextResponse.json({ error: "已被认领" }, { status: 409 });
    db.prepare("UPDATE customers SET claimed_by = ?, status = '跟进中', updated_at = datetime('now') WHERE id = ?").run(auth.name, id);
    insertPointsRecord(db, auth.name!, 5, `认领客户「${(c as any).company_name}」`, "customer_claim", String(id));
    logOperation(auth.name, "认领客户", "customer", String(id), c.company_name);
    const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(id);
    return NextResponse.json(customerOrderProjection(db, auth, row));
  }

  // Activate: wake up a 沉睡 customer
  if (body.action === "activate") {
    const { id } = body;
    if (!id) return NextResponse.json({ error: "缺少客户 ID" }, { status: 400 });
    const db = getDb();
    const c = db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as any;
    if (!c) return NextResponse.json({ error: "客户不存在" }, { status: 404 });
    if (c.status !== "沉睡") return NextResponse.json({ error: "只能激活沉睡客户" }, { status: 400 });
    db.prepare("UPDATE customers SET claimed_by = ?, status = '跟进中', updated_at = datetime('now') WHERE id = ?").run(auth.name, id);
    insertPointsRecord(db, auth.name!, 8, `激活沉睡客户「${(c as any).company_name}」`, "customer_activate", String(id));
    const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(id);
    return NextResponse.json(customerOrderProjection(db, auth, row));
  }

  // Release: admin resets customer to 潜在 (points kept, no deduction)
  if (body.action === "release") {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
    const { id } = body;
    if (!id) return NextResponse.json({ error: "缺少客户 ID" }, { status: 400 });
    const db = getDb();
    const c = db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as any;
    if (!c) return NextResponse.json({ error: "客户不存在" }, { status: 404 });

    // 检查是否有进行中的订单
    const ongoing = db.prepare(
      "SELECT COUNT(*) as cnt FROM orders WHERE customer_name = ? AND status = '进行中'"
    ).get(c.company_name) as any;
    if (ongoing.cnt > 0) {
      return NextResponse.json({ error: "该客户还有进行中的订单，无法释放" }, { status: 400 });
    }

    // 释放回公海：同时解除状态锁定，让客户重新进入自动流转
    db.prepare(
      "UPDATE customers SET claimed_by = '', status = '潜在', status_locked = 0, updated_at = datetime('now') WHERE id = ?"
    ).run(id);
    logOperation(auth.name, "释放客户", "customer", String(id), c.company_name);
    const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(id);
    return NextResponse.json(customerOrderProjection(db, auth, row));
  }

  // VAT import: batch import selected vat customers
  if (body.action === "vat-import") {
    const { ids } = body;
    if (!ids || !Array.isArray(ids) || !ids.length) return NextResponse.json({ error: "请选择要导入的客户" }, { status: 400 });
    const db = getDb();
    let imported = 0;
    const insertStmt = db.prepare("INSERT OR IGNORE INTO customers (company_name, source_channel, status) VALUES (?, 'VAT白名单', '潜在')");
    const tx = db.transaction(() => {
      for (const vatId of ids) {
        const vc = db.prepare("SELECT company_name FROM vat_customers WHERE id = ?").get(vatId) as any;
        if (vc) {
          const r = insertStmt.run(vc.company_name);
          if (r.changes > 0) imported++;
        }
      }
    });
    tx();
    return NextResponse.json({ imported });
  }

  // === Standard create ===
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可创建客户" }, { status: 403 });
  const { company_name } = body;
  if (!company_name?.trim()) return NextResponse.json({ error: "请输入公司名称" }, { status: 400 });

  const db = getDb();
  const existing = db.prepare("SELECT id FROM customers WHERE company_name = ?").get(company_name.trim());
  if (existing) return NextResponse.json({ error: "该公司已存在" }, { status: 409 });

  const result = db.prepare(`
    INSERT INTO customers (company_name, industry, company_type, founded_at, source_channel, owner_name, owner_wechat, handler_name, handler_wechat, willingness, demand_tags, status, total_deal_amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    company_name.trim(), body.industry || "", body.company_type || "",
    body.founded_at || "", body.source_channel || "", body.owner_name || "",
    body.owner_wechat || "", body.handler_name || "", body.handler_wechat || "",
    body.willingness || "", body.demand_tags || "", body.status || "潜在",
    body.total_deal_amount || 0
  );
  logOperation(auth.name, "录入客户", "customer", String(result.lastInsertRowid), company_name.trim());
  const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(result.lastInsertRowid);
  return NextResponse.json(row, { status: 201 });
}

// PATCH /api/customers
export async function PATCH(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  if (auth.role === "client") return NextResponse.json({ error: "无权限" }, { status: 403 });

  const body = await readJson(req);
  const { id } = body;
  if (!id) return NextResponse.json({ error: "缺少客户 ID" }, { status: 400 });

  const db = getDb();

  // 需多联络标记：只有认领人本人或管理员能改
  if (body.need_more_contact !== undefined) {
    const c = db.prepare("SELECT claimed_by FROM customers WHERE id = ?").get(id) as any;
    if (!c) return NextResponse.json({ error: "客户不存在" }, { status: 404 });
    if (auth.role !== "admin" && c.claimed_by !== auth.name) {
      return NextResponse.json({ error: "只有认领人或管理员能标记" }, { status: 403 });
    }
    body.need_more_contact = body.need_more_contact ? 1 : 0;
  }

  // 如果修改 claimed_by，执行积分转移
  if (body.claimed_by !== undefined) {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可修改认领人" }, { status: 403 });
    const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as any;
    if (!customer) return NextResponse.json({ error: "客户不存在" }, { status: 404 });
    const oldClaimedBy = customer.claimed_by || "";
    const newClaimedBy = body.claimed_by.trim();

    // 相同不处理
    if (oldClaimedBy && newClaimedBy && oldClaimedBy !== newClaimedBy) {
      // 查找旧认领人名下与该客户关联的所有积分
      const oldPoints = db.prepare(
        `SELECT * FROM points_records
         WHERE employee_name = ? AND ref_id = ? AND rule_key IN ('customer_claim','customer_followup','customer_activate','customer_upgrade','customer_deal')
         AND status != '已撤销'`
      ).all(oldClaimedBy, String(id)) as any[];

      const transferNote = `客户「${customer.company_name}」认领人转移：从 ${oldClaimedBy} 转到 ${newClaimedBy}`;

      for (const r of oldPoints) {
        // 撤销旧认领人的积分
        db.prepare(
          "INSERT INTO points_records (employee_name, points, reason, rule_key, ref_type, ref_id, created_by) VALUES (?, ?, ?, ?, 'customer', ?, 'system')"
        ).run(oldClaimedBy, -r.points, `${transferNote}（扣回原 ${r.rule_key} ${r.points} 分）`, r.rule_key, String(id));

        // 给新认领人加上同等积分
        db.prepare(
          "INSERT INTO points_records (employee_name, points, reason, rule_key, ref_type, ref_id, created_by) VALUES (?, ?, ?, ?, 'customer', ?, 'system')"
        ).run(newClaimedBy, r.points, `${transferNote}（转入原 ${r.rule_key} ${r.points} 分）`, r.rule_key, String(id));
      }
    }
  }

  const _e = validateEnums({ "customers.status": body.status });
  if (_e) return NextResponse.json({ error: _e }, { status: 400 });
  const fields = ["company_name","industry","company_type","founded_at","source_channel","owner_name","owner_wechat","handler_name","handler_wechat","willingness","demand_tags","status","total_deal_amount","claimed_by","need_more_contact"];
  const sets: string[] = [];
  const vals: any[] = [];
  for (const f of fields) {
    if (body[f] !== undefined) { sets.push(`${f}=?`); vals.push(body[f]); }
  }
  if (!sets.length) return NextResponse.json({ error: "无更新字段" }, { status: 400 });
  sets.push("updated_at=datetime('now')");
  // 手动改过状态就锁定，之后自动流转规则不再覆盖它（否则下次刷新列表就被打回去）
  if (body.status !== undefined) sets.push("status_locked=1");

  db.prepare(`UPDATE customers SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
  logOperation(auth.name, "编辑客户", "customer", String(id));
  const row = db.prepare("SELECT * FROM customers WHERE id = ?").get(id);
  return NextResponse.json(customerOrderProjection(db, auth, row));
}

// DELETE /api/customers?id=xxx
export async function DELETE(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  if (auth.role === "client") return NextResponse.json({ error: "无权限" }, { status: 403 });
  if (auth.role !== "admin") return NextResponse.json({ error: "无权限" }, { status: 403 });

  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "缺少客户 ID" }, { status: 400 });

  const db = getDb();
  db.prepare("DELETE FROM customer_follow_ups WHERE customer_id = ?").run(id);
  db.prepare("DELETE FROM customer_points WHERE customer_id = ?").run(id);
  db.prepare("DELETE FROM customers WHERE id = ?").run(id);
  return NextResponse.json({ success: true });
}
