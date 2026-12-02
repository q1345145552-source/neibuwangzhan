import { orderAccessScope, orderMoneyScope, withoutOrderMoney } from "@/lib/order-access";
import { publicOrder } from "@/lib/client-view";
import { getClientCustomerNames, customerNameFilter } from "@/lib/client-scope";
import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { validateEnums } from "@/lib/enums";
import { readJson } from "@/lib/req";
import { getDb, getOrderStepsWithDocs, logOperation } from "@/lib/db";
import { subServices } from "@/lib/constants";
import { isStepClosed, currentOpenSteps } from "@/lib/step-status";
import { currentStepTimings } from "@/lib/step-overdue";
import { checkOrderCustomer, createOrderCustomer, customerForGroupName } from "@/lib/order-customer";
import { checkGroupName, groupNameTaken, GroupNameError, linkedAccount, rememberGroupName } from "@/lib/storefront-accounts";
import { pushOrderToStorefront, StorefrontPushError } from "@/lib/storefront-push";
import { requestProgressFlush } from "@/lib/progress-sync";
import { awaitingConfirmationSql } from "@/lib/order-confirm";
import { orderNumberInfo } from "@/lib/order-display-no";
import { insertOrderRebate, readOrderAgentFields } from "@/lib/agents";

// GET /api/orders?business_type_id=&status=
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });

  const db = getDb();
  const { searchParams } = new URL(req.url);
  const businessTypeId = searchParams.get("business_type_id");
  const status = searchParams.get("status");

  const moneyScope = auth.role === "employee" ? orderMoneyScope(db, auth) : null;
  let sql = moneyScope
    ? `SELECT o.*, CASE WHEN ${moneyScope.clause} THEN 1 ELSE 0 END AS _can_view_money FROM orders o`
    : "SELECT o.* FROM orders o";
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (auth.role === "client") {
    const { names } = getClientCustomerNames(auth.id, auth.name);
    const scope = customerNameFilter(names);
    conditions.push(scope.clause);
    params.push(...scope.params);
  }

  if (auth.role === "employee") {
    const scope = orderAccessScope(db, auth);
    conditions.push(scope.clause);
    params.push(...scope.params);
  }

  if (businessTypeId) {
    conditions.push("business_type_id = ?");
    params.push(Number(businessTypeId));
  }
  if (status) {
    conditions.push("status = ?");
    params.push(status);
  }
  if (conditions.length > 0) {
    sql += " WHERE " + conditions.join(" AND ");
  }
  sql += " ORDER BY created_at DESC";

  const rows = db.prepare(sql).all(...(moneyScope?.params || []), ...params);
  if (auth.role === "client") return NextResponse.json(rows.map(publicOrder));
  const summary = withListSummary(db, rows as ListOrder[]);
  return NextResponse.json(auth.role === "employee" ? summary.map(row => {
    const { _can_view_money, ...order } = row as typeof row & { _can_view_money: number };
    return _can_view_money ? { ...order, can_view_money: true } : withoutOrderMoney(order);
  }) : summary);
}

type ListOrder = { id: string; business_type_id: number; total_amount: number; currency: string | null; status: string; responsible_person: string | null };
/**
 * 订单列表给员工看的摘要（2026-10-16）：做到第几步、当前步骤和经办人、有没有卡住；
 * 收款（只算老板核对过「已到账」的收入，同币种跟订单金额比）；客户站单号（客户报 ORD… 也能搜到）。
 * 一次把步骤、费用、来源单号按单分组，不逐单查库。
 */
function withListSummary(db: ReturnType<typeof getDb>, rows: ListOrder[]) {
  if (!rows.length) return rows;
  const steps = db.prepare("SELECT order_id, step_order, step_name, status, assignee FROM order_steps ORDER BY order_id, step_order, id").all() as
    { order_id: string; step_order: number; step_name: string; status: string; assignee: string | null }[];
  const stepsBy = new Map<string, typeof steps>();
  for (const st of steps) { const l = stepsBy.get(st.order_id); if (l) l.push(st); else stepsBy.set(st.order_id, [st]); }
  const money = db.prepare(`SELECT order_id, COALESCE(currency,'CNY') AS currency,
      SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END) AS arrived,
      SUM(CASE WHEN status IN ('待核对','pending') THEN 1 ELSE 0 END) AS waiting
    FROM finances WHERE type = 'income' GROUP BY order_id, COALESCE(currency,'CNY')`).all() as { order_id: string; currency: string; arrived: number; waiting: number }[];
  const moneyBy = new Map<string, typeof money>();
  for (const m of money) { const l = moneyBy.get(m.order_id); if (l) l.push(m); else moneyBy.set(m.order_id, [m]); }
  // 客户站单号 + 显示编号（业务系统来的单显示业务系统单号，拆成几张的加 -1、-2，2026-10-22），同一次读完
  const numbers = orderNumberInfo(db);
  // 客户站来的单：客户站账单付没付（客户站标「已付」时会同步过来，2026-10-16）
  const clientBilling = new Map<string, string>();
  try {
    for (const r of db.prepare("SELECT source_order_no, financial_json FROM sync_orders").all() as { source_order_no: string; financial_json: string }[]) {
      try { const f = JSON.parse(r.financial_json) as { billingStatus?: string }; if (f.billingStatus) clientBilling.set(r.source_order_no, f.billingStatus); } catch { /* 坏数据不算 */ }
    }
  } catch { /* 老库没有这张表 */ }
  // 当前步骤超时（流程设置里设了预计天数的，2026-10-16）
  const overdueBy = new Map<string, { step: string; elapsed: number; expected: number }>();
  try {
    for (const t of currentStepTimings(db, new Date(), new Set(rows.map((r) => r.id)))) {
      if (t.overdue && t.expectedDays != null && !overdueBy.has(t.orderId)) overdueBy.set(t.orderId, { step: t.stepName, elapsed: t.elapsedDays, expected: t.expectedDays });
    }
  } catch (error) { console.error("[orders] 超时计算失败:", error); }
  // 客户站来的单还在等确认（2026-10-19）：列表显示「待确认」
  const awaiting = new Set((db.prepare(`SELECT o.id FROM orders o WHERE ${awaitingConfirmationSql("o")}`).all() as { id: string }[]).map((r) => r.id));
  return rows.map((o) => {
    const list = stepsBy.get(o.id) || [];
    const closed = list.filter((x) => isStepClosed(x.status));
    // 当前停在哪一步：跟超时、办理月报同一口径（公司注册各步互不阻塞，可能同时有几步在办）
    const currentSteps = currentOpenSteps(o.business_type_id, (o as ListOrder & { sub_service_type?: string | null }).sub_service_type, list);
    const current = currentSteps[0] || null;
    const cur = o.currency || "CNY";
    const m = moneyBy.get(o.id) || [];
    return {
      ...o,
      source_order_no: numbers.get(o.id)?.source || "",
      display_no: numbers.get(o.id)?.display || o.id,
      awaiting_confirmation: awaiting.has(o.id),
      progress: {
        total: list.length,
        closed: closed.length,
        current_step: current?.step_name || "",
        current_assignee: current ? ((current.assignee || "").trim() || "") : "",
        more_active: Math.max(currentSteps.length - 1, 0),
        blocked: list.filter((x) => x.status === "阻塞").map((x) => x.step_name),
        overdue: overdueBy.get(o.id) || null,
      },
      payment: {
        arrived: m.filter((x) => x.currency === cur).reduce((n, x) => n + Number(x.arrived || 0), 0),
        arrived_other: m.filter((x) => x.currency !== cur).reduce((n, x) => n + Number(x.arrived || 0), 0),
        waiting: m.reduce((n, x) => n + Number(x.waiting || 0), 0),
        has_income: m.length > 0,
        // 有没有老板核对过「已到账」的收入（不分币种）：金额没填的单靠它判断收没收到钱
        has_arrived: m.some((x) => Number(x.arrived || 0) > 0),
        // 客户站来的单才有：客户站账单 paid / unpaid
        client_billing: numbers.has(o.id) ? clientBilling.get(numbers.get(o.id)!.source) || null : null,
      },
    };
  });
}

// POST /api/orders
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  if (auth.role === "client") return NextResponse.json({ error: "无权限" }, { status: 403 });

  const db = getDb();

  const body = await readJson(req);
  // 建单时挂代理（2026-11-03）：管理员代理和返点一起带；员工只能带代理，带返点直接 403
  const agentFields = readOrderAgentFields(db, body, auth.role);
  if ("error" in agentFields) return NextResponse.json({ error: agentFields.error }, { status: agentFields.status });
  const { customer_name, business_type_id, description, responsible_person, total_amount, sub_service_type, address_type, monthly_rent, currency, trademark_name } = body;

  const _e = validateEnums({ "orders.currency": currency });
  if (_e) return NextResponse.json({ error: _e }, { status: 400 });
  if ((!customer_name && !body.storefront_account_id) || !business_type_id) {
    return NextResponse.json({ error: "请选客户和业务线" }, { status: 400 });
  }

  const id = `ORD-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const now = new Date().toISOString();
  const ssType = sub_service_type || "";
  // 老板 2026-12-02：员工建单强制归自己，管理员必须选择在岗员工或管理员。
  const rp = auth.role === "admin" ? String(responsible_person ?? "").trim() : auth.name;
  if (!rp.trim()) return NextResponse.json({ error: "请选择负责人" }, { status: 400 });
  if (auth.role === "admin" && !db.prepare(
    "SELECT 1 FROM employees WHERE name = ? AND role IN ('admin','employee') AND status IN ('在职','试用期','待离职')"
  ).get(rp)) {
    return NextResponse.json({ error: "负责人只能选在职员工或管理员" }, { status: 400 });
  }
  // 「待分类」只给客户站、商城转来的单用：员工手建的待分类单改派不了，只能取消重建（2026-10-16）
  const btRow = db.prepare("SELECT name FROM business_types WHERE id = ?").get(Number(business_type_id)) as { name: string } | undefined;
  if (btRow?.name === "待分类") return NextResponse.json({ error: "「待分类」只用于客户站、商城转来的单，请选具体业务线；拿不准就先问负责人" }, { status: 400 });
  // 有具体服务的业务线必须选一个：不选会套成通用流程，建完改不了（2026-10-15）
  const options = subServices[Number(business_type_id)] || [];
  if (options.length && !options.some((o) => o.key === ssType)) {
    return NextResponse.json({ error: "请选择子类型" }, { status: 400 });
  }
  // 2026-10-28 老板：建单直接挂到客户在业务系统的账号下（账号在内部开：登录名、密码、客户群名），提交就推过去，不用再另外推。
  // 订单上的客户名称就是客户群名，客户管理里没有就跟订单一起录进去（customerForGroupName）。
  const accountId = String(body.storefront_account_id ?? "").trim();
  let account: { account_id: string; group_name: string; login: string; known: boolean } | null = null;
  if (accountId) {
    if (accountId.length > 64) return NextResponse.json({ error: "客户账号不对" }, { status: 400 });
    const known = linkedAccount(db, accountId);
    let groupName: string;
    try { groupName = known ? known.group_name : checkGroupName(body.group_name); }
    catch (e) { return NextResponse.json({ error: e instanceof GroupNameError ? e.message : "请填客户群名" }, { status: 400 }); }
    const taken = known ? null : groupNameTaken(db, groupName, accountId);
    if (taken) return NextResponse.json({ error: `客户群名「${taken.group_name}」已经给了账号 ${taken.login || taken.account_id}，换一个名字，或者直接选那个账号` }, { status: 409 });
    // 业务系统只收人民币，客户看得到账单：金额要填准
    const amount = Number(total_amount);
    if ((currency || "CNY") !== "CNY") return NextResponse.json({ error: "客户看到的账单只收人民币，金额请填人民币" }, { status: 400 });
    if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6)
      return NextResponse.json({ error: "请填金额（人民币，大于 0，最多两位小数）：客户登录就能看到这张单的账单" }, { status: 400 });
    account = { account_id: accountId, group_name: groupName, login: known?.login || String(body.account_login ?? "").trim().slice(0, 254), known: !!known };
  }
  // 没选账号的（老接口）：客户要从「客户管理」里选，没有的当场新建（2026-10-16，2A，见 order-customer.ts）
  const customer = account ? customerForGroupName(db, account.group_name) : checkOrderCustomer(db, customer_name, body.new_customer, auth.role);
  if (!customer.ok) return NextResponse.json({ error: customer.error }, { status: customer.status });

  try {
    const insertAll = db.transaction(() => {
      if (customer.create) createOrderCustomer(db, customer.name, auth.name || "", id);
      if (account && !account.known) rememberGroupName(db, account, auth.name || "");
      const insParams = [id, customer.name, business_type_id, ssType, address_type || "client", monthly_rent || 0, rp, description || "", total_amount || 0, currency || "CNY", trademark_name || "", now, now];
      db.prepare(
        "INSERT INTO orders (id, customer_name, business_type_id, sub_service_type, address_type, monthly_rent, status, responsible_person, description, total_amount, currency, trademark_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '待处理', ?, ?, ?, ?, ?, ?, ?)"
      ).run(...insParams);

      const steps = getOrderStepsWithDocs(Number(business_type_id), ssType, address_type);
      const insertStep = db.prepare(
        "INSERT INTO order_steps (order_id, step_name, step_order, status, assignee, notes, expected_days, template_version_id, public_name) VALUES (?, ?, ?, '待处理', ?, ?, ?, ?, ?)"
      );
      const insertStepDoc = db.prepare(
        "INSERT INTO step_documents (step_id, order_id, document_name, status) VALUES (?, ?, ?, 'pending')"
      );
      steps.forEach((step, i) => {
        const res = insertStep.run(id, step.name, i + 1, step.assignee, step.notes || "", step.expected_days ?? null, step.template_version_id ?? null, step.public_name ?? null);
        // 按步骤模板同步生成"所需文件"清单，供订单详情页跟踪上传状态
        for (const docName of step.docs) {
          insertStepDoc.run(res.lastInsertRowid, id, docName);
        }
      });
      if (agentFields.input) insertOrderRebate(db, id, agentFields.input, auth.name || "");
    });

    insertAll();
    logOperation(auth.name, "创建订单", "order", id, `客户:${customer.name} 业务线:${business_type_id}${customer.create ? "（客户当场新建）" : ""}`);

    // 查找客户池中匹配的客户
    const poolCustomer = db.prepare("SELECT * FROM customers WHERE company_name = ?").get(customer.name) as { id: number; status: string; claimed_by: string | null } | undefined;

    // 自动升级客户状态：跟进中 → 已合作，并给升级加分
    if (poolCustomer && poolCustomer.status === '跟进中') {
      db.prepare("UPDATE customers SET status = '已合作', updated_at = datetime('now') WHERE id = ?").run(poolCustomer.id);
      if (poolCustomer.claimed_by) {
        const reason = `客户「${customer.name}」升级为已合作`;
        db.prepare("INSERT INTO points_records (employee_name, points, reason, rule_key, ref_type, ref_id, created_by) VALUES (?, 10, ?, 'customer_upgrade', 'customer', ?, 'system')").run(poolCustomer.claimed_by, reason, String(poolCustomer.id));
      }
    }

    // 成交奖励：给认领员工加 10 分
    if (poolCustomer && poolCustomer.claimed_by) {
      const reason = `成交订单 ORD-关联客户「${customer.name}」`;
      db.prepare("INSERT INTO points_records (employee_name, points, reason, rule_key, ref_type, ref_id, created_by) VALUES (?, 10, ?, 'customer_deal', 'customer', ?, 'system')").run(poolCustomer.claimed_by, reason, String(poolCustomer.id));
    }

    // 挂到客户账号：建好就推过去（编号换成业务系统单号）。推不过去订单照样建好，员工在订单页「业务系统」里再推
    if (account) {
      try {
        const pushed = await pushOrderToStorefront(db, id, { customer_id: account.account_id, amount: Number(total_amount) }, auth.name || "");
        requestProgressFlush();
        const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(pushed.id);
        return NextResponse.json({ ...(order as object), storefront: { source_order_no: pushed.source_order_no, link: pushed.link, pending: pushed.pending } }, { status: 201 });
      } catch (error) {
        if (!(error instanceof StorefrontPushError)) console.error("[POST /api/orders] 建单后推到业务系统失败:", error);
        // 账号在业务系统里没了 / 停用了：pushOrderToStorefront 已经把它的客户群名放开
        const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
        return NextResponse.json({ ...(order as object), storefront_error: error instanceof StorefrontPushError ? error.message : "推到业务系统失败" }, { status: 201 });
      }
    }

    const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
    return NextResponse.json(order, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "服务器内部错误";
    console.error("[POST /api/orders] 错误:", msg, err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
