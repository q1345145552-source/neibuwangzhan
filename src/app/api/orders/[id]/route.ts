import { orderAccessResponse, canViewOrderMoney, withoutOrderMoney, ORDER_MONEY_ERROR } from "@/lib/order-access";
import { readOrderPurchase } from "@/lib/commerce-terms";
import { publicOrder, publicSteps } from "@/lib/client-view";
import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { readJson } from "@/lib/req";
import { getDb, getLegacyOrderStepsWithDocs, getOrderStepsWithDocs, logOperation } from "@/lib/db";
import { checkOrderCustomer, createOrderCustomer } from "@/lib/order-customer";
import { subServices } from "@/lib/constants";
import { orderStatusFromSteps } from "@/lib/step-status";
import { isUnclaimedUnclassified, notifyNextStep, settleUnclassifiedClaim } from "@/lib/order-alerts";
import { queueProgressEventsForOrder, requestProgressFlush } from "@/lib/progress-sync";
import { approvePending } from "@/lib/cancel-sync";
import { isClientOrderVisible } from "@/lib/client-scope";
import { AWAITING_CONFIRMATION_ERROR, confirmationOf, isAwaitingConfirmation } from "@/lib/order-confirm";
import { resolveStepCopies } from "@/lib/step-public-copy";
import { kitForOrder } from "@/lib/order-kit";
import { orderDisplayNumber } from "@/lib/order-display-no";
import { hasPaidRebate } from "@/lib/agents";
import { sourceOrderOf } from "@/lib/delivery-sync";
import { CustomerPaymentError, setCustomerOrderAmount } from "@/lib/customer-payment";

// 待分类改派（2026-10-03 老板选 A）：客户站同步的待分类单改到正式业务线时，换成那条线的整套流程。
const UNCLASSIFIED_SUB = "storefront-unclassified";
const DELIVER_STEP = "办理并交付";
class ReassignConflict extends Error {}
class AmountConflict extends Error {}

// GET /api/orders/:id
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });

  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  // 此通用详情接口也是客户可达入口；与 external 接口共用范围，禁止绕过同步单隔离。
  if (auth.role === "client" && !isClientOrderVisible(auth.id, auth.name, id)) {
    return NextResponse.json({ error: "订单不存在" }, { status: 404 });
  }
  const db = getDb();

  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!order) {
    return NextResponse.json({ error: "订单不存在" }, { status: 404 });
  }

  const steps = db.prepare(
    "SELECT * FROM order_steps WHERE order_id = ? ORDER BY step_order"
  ).all(id);

  if (auth.role === "client") return NextResponse.json({ ...publicOrder(order), steps: publicSteps(steps, order) });
  // 客户站来的单：带上客户站单号和客户站账单付没付（跟订单列表同一个查法，只读，2026-10-16）
  const source = db.prepare("SELECT source_order_no FROM sync_inbox WHERE internal_order_id = ? ORDER BY line_no, copy_no LIMIT 1").get(id) as { source_order_no: string } | undefined;
  let clientBilling: string | null = null;
  if (source) {
    try {
      const row = db.prepare("SELECT financial_json FROM sync_orders WHERE source_order_no = ?").get(source.source_order_no) as { financial_json: string } | undefined;
      clientBilling = row ? (JSON.parse(row.financial_json) as { billingStatus?: string }).billingStatus || null : null;
    } catch { /* 坏数据不显示 */ }
  }
  // 订单确认（2026-10-19）：还在等确认 → 页面显示「待确认」和「确认订单」；同一笔客户订单拆出几张（确认时一起确认）
  const awaitingConfirmation = isAwaitingConfirmation(db, id);
  const confirmGroupSize = source ? (db.prepare("SELECT COUNT(DISTINCT internal_order_id) AS n FROM sync_inbox WHERE source_order_no = ? AND internal_order_id IS NOT NULL AND internal_order_id <> ''").get(source.source_order_no) as { n: number }).n : 0;
  // 每一步客户看到的子标题和说明（2026-10-20）：订单详情里显示在步骤名下面，跟客户站看到的是同一份
  const copies = resolveStepCopies(order as Record<string, unknown>, steps as { step_name: string; public_name?: string | null }[]);
  // 客户给这一步打的分（2026-10-20）：显示在步骤下面
  const ratings = new Map((db.prepare("SELECT step_order, stars, comment, rated_at FROM step_ratings WHERE internal_order_id = ?").all(id) as
    { step_order: number; stars: number; comment: string; rated_at: string }[]).map(r => [r.step_order, { stars: r.stars, comment: r.comment, rated_at: r.rated_at }]));
  const stepsWithCopy = (steps as Record<string, unknown>[]).map((step, i) => ({ ...step, customer_copy: copies[i], customer_rating: ratings.get(Number(step.step_order)) ?? null }));
  const response = { ...order as object, steps: stepsWithCopy, commerce_purchase: readOrderPurchase(db,id), source_order_no: source?.source_order_no || "", display_no: orderDisplayNumber(db, id), client_billing: clientBilling,
    awaiting_confirmation: awaitingConfirmation, confirmation: confirmationOf(db, id), confirm_group_size: confirmGroupSize,
    // 流程设置里给这套流程配的说明书、资料收集表（客户在业务系统能看到，2026-10-20）
    customer_kit: kitForOrder(db, id).map(({ id: fileId, kind, name, file_url }) => ({ id: fileId, kind, name, file_url })) };
  return NextResponse.json(auth.role === "employee"
    ? canViewOrderMoney(db, auth, id) ? { ...response, can_view_money: true } : withoutOrderMoney(response)
    : response);
}

// PATCH /api/orders/:id
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  if (auth.role === "client") return NextResponse.json({ error: "无权限" }, { status: 403 });

  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  const db = getDb();

  const existing = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!existing) return NextResponse.json({ error: "订单不存在" }, { status: 404 });

  const body = await readJson(req);
  // 老板 2026-12-02：负责人真正变化才算修改；原值随表单带回时不写此列，保留老单（含空值）的原样。
  const previousOwner = (existing as { responsible_person: string | null }).responsible_person;
  const ownerChanged = body.responsible_person !== undefined && String(body.responsible_person ?? "") !== String(previousOwner ?? "");
  const nextOwner = String(body.responsible_person ?? "").trim();
  if (ownerChanged && auth.role !== "admin") {
    return NextResponse.json({ error: "只有管理员能修改负责人" }, { status: 403 });
  }
  if (ownerChanged && !nextOwner) return NextResponse.json({ error: "请选择负责人" }, { status: 400 });
  const canSeeMoney = auth.role !== "employee" || canViewOrderMoney(db, auth, id);
  if (!canSeeMoney && ["total_amount", "currency", "monthly_rent", "expected_total_amount"].some(key => body[key] !== undefined)) {
    return NextResponse.json({ error: ORDER_MONEY_ERROR }, { status: 403 });
  }
  // Native sales have immutable purchased scope and a separate invoice. A generic
  // fulfillment edit must not become a second pricing/cancellation/assignment writer.
  const commerce = (existing as { source_system?: string }).source_system === "commerce";
  if (commerce) {
    const row = existing as Record<string, unknown>;
    const fixed = ["customer_name","business_type_id","sub_service_type","address_type","monthly_rent","total_amount","currency","trademark_name"];
    if (body.cancel === true || body.restore === true || body.status !== undefined ||
        fixed.some(key => body[key] !== undefined && String(body[key]) !== String(row[key] ?? ""))) {
      return NextResponse.json({ error: "商城成交资料和账单保持原值；取消、改派及调账尚未接入本批入口" }, { status: 409 });
    }
  }
  const current = existing as { source_system?: string; total_amount: number; currency: string; monthly_rent: number };
  const synchronized = Boolean(current.source_system) || Boolean(db.prepare(
    "SELECT 1 FROM sync_inbox WHERE internal_order_id = ? LIMIT 1"
  ).get(id));
  if (synchronized && (body.cancel === true || body.restore === true) && auth.role !== 'admin') {
    return NextResponse.json({ error: '同步订单取消和恢复仅管理员可操作' }, { status: 403 });
  }
  if (body.cancel === true && body.restore === true) return NextResponse.json({error:'取消和恢复不能同时提交'}, {status:400});
  // 同步单的币种、月租以客户站账单为准；同值字段随编辑表单提交仍可保存备注/流程。
  const otherFinancialChange =
    (body.currency !== undefined && String(body.currency || "CNY") !== String(current.currency || "CNY")) ||
    (body.monthly_rent !== undefined && Number(body.monthly_rent) !== Number(current.monthly_rent));
  if (synchronized && otherFinancialChange) {
    return NextResponse.json({ error: "同步订单金额由客户站账单维护，请在客户站调整" }, { status: 403 });
  }
  // 金额（2026-11-09 老板：「要内部系统可以直接去改」）：同步单改金额，保存时先让业务系统把客户的账单改成同样的数，
  // 改成了内部再存（见下面事务前）。只认一笔客户订单对应这一张内部单、账单台账齐全的人民币单；拆成几张的到业务系统改整笔。
  // 页面带上打开时看到的金额（expected_total_amount）：页面打开后别人改过金额的，只改描述不会把金额改回旧的，要改金额先刷新。
  // 同步单的金额只在真改（先改了业务系统账单）时才写；没改的不写回，免得旧页面、怪格式的同值把库里的数换掉。
  // 金额一律按「分」比（100.000000001 跟 100 算同一个数）
  const cents = (v: unknown) => Math.round(Number(v) * 100);
  let storefrontAmount: { sourceOrderNo: string; amount: number } | null = null;
  let writeAmount = !synchronized && body.total_amount !== undefined;
  let amountTouched = false;
  if (synchronized && body.total_amount !== undefined) {
    const now = Number(current.total_amount);
    const seen = body.expected_total_amount;
    if (seen !== undefined && (typeof seen !== "number" || !Number.isFinite(seen))) {
      return NextResponse.json({ error: "页面带来的原金额不对，请刷新页面再改" }, { status: 400 });
    }
    if (seen === undefined) {
      // 没带原金额（上线前打开、还没刷新的旧页面）：金额没变照旧，要改金额先刷新
      if (cents(body.total_amount) !== cents(now)) return NextResponse.json({ error: "页面是旧的，请刷新页面再改金额" }, { status: 409 });
    } else if (cents(seen) !== cents(now)) {
      // 页面打开后金额被改过：没动金额的，别的照存；动了金额的拦下
      if (cents(body.total_amount) !== cents(seen)) return NextResponse.json({ error: `金额刚被改过（现在是 ${now} 元），请刷新页面再改` }, { status: 409 });
    } else {
      amountTouched = cents(body.total_amount) !== cents(now);
    }
  }
  if (amountTouched) {
    const raw = body.total_amount;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 10_000_000_000 || Math.abs(raw * 100 - Math.round(raw * 100)) > 1e-6) {
      return NextResponse.json({ error: "金额要填大于 0 的数，最多两位小数" }, { status: 400 });
    }
    const amount = Math.round(raw * 100) / 100;
    if (String(current.currency || "CNY") !== "CNY") {
      return NextResponse.json({ error: "这张单不是人民币，金额请到业务系统「订单管理」改成交价" }, { status: 409 });
    }
    const sourceOrderNo = sourceOrderOf(db, id);
    if (!sourceOrderNo || current.source_system !== "storefront" || !db.prepare("SELECT 1 FROM sync_orders WHERE source_order_no = ?").get(sourceOrderNo)) {
      return NextResponse.json({ error: "同步订单金额由客户站账单维护，请在客户站调整" }, { status: 403 });
    }
    const pieces = (db.prepare("SELECT COUNT(*) AS n FROM sync_inbox WHERE source_order_no = ?").get(sourceOrderNo) as { n: number }).n;
    if (pieces !== 1) {
      return NextResponse.json({ error: "这张单是客户一笔订单拆成几张办理的，金额请到业务系统「订单管理」改整笔订单的成交价" }, { status: 409 });
    }
    storefrontAmount = { sourceOrderNo, amount };
    writeAmount = true;
  }
  // 待分类改派：只认子服务还是 storefront-unclassified 的单，换到别的业务线（或给旧单补选具体服务）时触发；
  // 有具体服务可选的业务线必须选一个，地址认证可选湘泰地址。换完子服务就不再是待分类，所以只会换一次。
  const row = existing as { business_type_id: number; sub_service_type?: string };
  let reassign: { businessTypeId: number; subServiceType: string; addressType: string } | null = null;
  if (row.sub_service_type === UNCLASSIFIED_SUB && body.business_type_id !== undefined &&
      (Number(body.business_type_id) !== Number(row.business_type_id) || (body.sub_service_type !== undefined && body.sub_service_type !== UNCLASSIFIED_SUB))) {
    const target = db.prepare("SELECT id, name FROM business_types WHERE id = ?").get(Number(body.business_type_id)) as { id: number; name: string } | undefined;
    if (!target) return NextResponse.json({ error: "业务线不存在" }, { status: 400 });
    if (target.name !== "待分类") {
      const options = subServices[target.id] || [];
      const sub = body.sub_service_type === undefined || body.sub_service_type === UNCLASSIFIED_SUB ? "" : String(body.sub_service_type);
      if (options.length ? !options.some(option => option.key === sub) : sub !== "") {
        return NextResponse.json({ error: options.length ? `改派到「${target.name}」要先选具体服务` : `「${target.name}」没有具体服务可选` }, { status: 400 });
      }
      reassign = { businessTypeId: target.id, subServiceType: sub, addressType: target.name === "地址认证" && body.address_type === "xiangtai" ? "xiangtai" : "client" };
    }
  }
  // 改派会把「确认归属」点完、整单变进行中，等于开始办理：没确认的客户站单先确认（2026-10-19）
  if (reassign && isAwaitingConfirmation(db, id)) return NextResponse.json({ error: AWAITING_CONFIRMATION_ERROR }, { status: 409 });

  // 非改派的普通编辑：改业务线、具体服务或地址类型时步骤不会跟着换，单子会跑到别的业务线列表里、步骤却还是原来那套。
  // 只在新组合的流程步骤和这张单现有步骤完全一样时放行（比如给没选具体服务的老单补选同一套流程的服务），否则拦下（2026-10-15）
  if (!reassign) {
    const cur = existing as { business_type_id: number; sub_service_type?: string | null; address_type?: string | null };
    const nextBt = body.business_type_id !== undefined ? Number(body.business_type_id) : Number(cur.business_type_id);
    const nextSub = body.sub_service_type !== undefined ? String(body.sub_service_type || "") : String(cur.sub_service_type || "");
    const nextAddr = body.address_type !== undefined ? String(body.address_type || "client") : String(cur.address_type || "client");
    const changed = nextBt !== Number(cur.business_type_id) || nextSub !== String(cur.sub_service_type || "") || nextAddr !== String(cur.address_type || "client");
    if (changed) {
      const stepNames = (db.prepare("SELECT step_name FROM order_steps WHERE order_id = ? ORDER BY step_order, id").all(id) as { step_name: string }[]).map(r => r.step_name);
      // 流程设置里改过名的，老单还是原来的步骤名：跟现在的流程或程序里的原样流程一样都算同一套；
      // 这张单是按系统里某套流程（任何一版）建的、新组合现在用的也是那一套，同样算（几种服务共用一套流程时换服务）
      const target = getOrderStepsWithDocs(nextBt, nextSub || undefined, nextAddr);
      const templateOf = (vid: number | null | undefined) => vid ? (db.prepare("SELECT template_id AS t FROM workflow_template_versions WHERE id = ?").get(vid) as { t: number } | undefined)?.t ?? null : null;
      const orderTemplates = (db.prepare("SELECT DISTINCT v.template_id AS t FROM order_steps s JOIN workflow_template_versions v ON v.id = s.template_version_id WHERE s.order_id = ?").all(id) as { t: number }[]).map(r => r.t);
      const targetTemplate = templateOf(target[0]?.template_version_id);
      const sameTemplate = targetTemplate != null && orderTemplates.length === 1 && orderTemplates[0] === targetTemplate;
      const sameFlow = stepNames.length > 0 && (sameTemplate || [target, getLegacyOrderStepsWithDocs(nextBt, nextSub || undefined, nextAddr)]
        .some(tpl => JSON.stringify(tpl.map(st => st.name)) === JSON.stringify(stepNames)));
      if (stepNames.length > 0 && !sameFlow) {
        return NextResponse.json({ error: "建单后不能改业务线、子类型或地址类型（步骤不会跟着换）。建错了请取消这张单，重新建一张。" }, { status: 409 });
      }
    }
  }

  const fields: string[] = [];
  const values: unknown[] = [];

  // 员工建的单改客户：跟新建订单一样要从客户管理里选、没有的当场新建（2026-10-16，2A）；没改、或客户站/商城来的单照旧
  let newCustomer: string | null = null;
  if (body.customer_name !== undefined) {
    const original = (existing as { customer_name?: string | null }).customer_name ?? "";
    const before = String(original).trim();
    let next: unknown = body.customer_name;
    // 员工建的单只多打了前后空格：算没改，照存原名（不然跟客户管理就对不上了）
    if (!synchronized && String(body.customer_name ?? "").trim() === before) next = original;
    if (!synchronized && String(body.customer_name ?? "").trim() !== before) {
      const customer = checkOrderCustomer(db, body.customer_name, body.new_customer, auth.role);
      if (!customer.ok) return NextResponse.json({ error: customer.error }, { status: customer.status });
      next = customer.name;
      if (customer.create) newCustomer = customer.name;
    }
    fields.push("customer_name = ?"); values.push(next);
  }
  if (reassign) {
    fields.push("business_type_id = ?", "sub_service_type = ?", "address_type = ?", "status = ?");
    values.push(reassign.businessTypeId, reassign.subServiceType, reassign.addressType, "进行中");
  } else if (body.business_type_id !== undefined) { fields.push("business_type_id = ?"); values.push(Number(body.business_type_id)); }
  if (ownerChanged) {
    // 负责人只能是员工：客户账号的名字不收（同步骤经办人的规矩，2026-10-16）；只在真改了的时候查，老单原样保存不受影响
    if (db.prepare("SELECT 1 FROM employees WHERE name = ? AND role = 'client'").get(nextOwner)
      && !db.prepare("SELECT 1 FROM employees WHERE name = ? AND role IN ('admin','employee')").get(nextOwner)) {
      return NextResponse.json({ error: "负责人只能选员工" }, { status: 400 });
    }
    fields.push("responsible_person = ?"); values.push(nextOwner);
  }
  if (body.description !== undefined) { fields.push("description = ?"); values.push(body.description); }
  if (writeAmount) { fields.push("total_amount = ?"); values.push(storefrontAmount ? storefrontAmount.amount : Number(body.total_amount)); }
  if (!reassign && body.sub_service_type !== undefined) { fields.push("sub_service_type = ?"); values.push(body.sub_service_type); }
  if (!reassign && body.address_type !== undefined) { fields.push("address_type = ?"); values.push(body.address_type); }
  if (body.monthly_rent !== undefined) { fields.push("monthly_rent = ?"); values.push(Number(body.monthly_rent)); }
  if (body.currency !== undefined) { fields.push("currency = ?"); values.push(body.currency || "CNY"); }
  if (body.trademark_name !== undefined) { fields.push("trademark_name = ?"); values.push(body.trademark_name); }

  // 取消订单：必须填取消原因
  if (body.cancel === true) {
    const reason = String(body.cancel_reason || "").trim();
    if (!reason) return NextResponse.json({ error: "请填写取消原因" }, { status: 400 });
    fields.push("status = ?"); values.push("客户取消");
    fields.push("cancel_reason = ?"); values.push(reason);
  }
  // 恢复订单：按步骤重新计算状态（回到跟着步骤走）
  if (body.restore === true) {
    const steps = db.prepare("SELECT status FROM order_steps WHERE order_id = ?").all(id) as { status: string }[];
    const newStatus = orderStatusFromSteps(steps.map((s) => s.status)) || "待处理";
    fields.push("status = ?"); values.push(newStatus);
    fields.push("cancel_reason = ?"); values.push("");
  }

  if (fields.length === 0) return NextResponse.json({ error: "没有要更新的字段" }, { status: 400 });

  // 同步单改金额：先改业务系统的账单，没改成这次什么都不存
  let remoteRevision = 0;
  if (storefrontAmount) {
    try {
      remoteRevision = await setCustomerOrderAmount(storefrontAmount.sourceOrderNo, storefrontAmount.amount, Number(current.total_amount));
    } catch (error) {
      if (error instanceof CustomerPaymentError) return NextResponse.json({ error: `${error.message}（内部这次的修改都没保存）` }, { status: error.status });
      throw error;
    }
  }
  // 业务系统那边已经改了、内部这边没存上：说清楚账单已经变了（随后到的账单新版本也会把内部金额改过来）
  const amountNote = storefrontAmount ? `（客户的账单已经改成 ${storefrontAmount.amount} 元，其他改动没保存，请刷新页面再保存一次）` : "";

  fields.push("updated_at = ?");
  values.push(new Date().toISOString());
  values.push(id);

  const sql = `UPDATE orders SET ${fields.join(", ")} WHERE id = ?`;
  let result: { queued: number; order: Record<string, unknown> };
  try {
    result = db.transaction(() => {
      // 等业务系统回话那几秒，这张单可能被别人改了：
      // 业务系统管理员又改了价、新账单先到内部 → 别拿这次的数盖掉更新的；
      // 别人改了这次也要写的字段（负责人、描述、改派等）→ 别拿打开页面时的旧值盖掉
      if (storefrontAmount) {
        const fresh = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Record<string, unknown>;
        const before = existing as Record<string, unknown>;
        const freshAmount = Number(fresh.total_amount);
        // 按账单版本号判断（光比金额分不出「改走又改回」）：
        // 内部已收到这次或更新的版本 → 金额必须已是目标值（之后只是确认收款等没动金额的，照存；动了金额的不写）；
        // 还没收到这次的版本 → 金额必须还是原值。
        const localRevision = (db.prepare("SELECT billing_revision FROM sync_orders WHERE source_order_no = ?").get(storefrontAmount.sourceOrderNo) as { billing_revision: number } | undefined)?.billing_revision ?? 0;
        const overtaken = cents(freshAmount) !== cents(localRevision >= remoteRevision ? storefrontAmount.amount : current.total_amount);
        if (overtaken) {
          throw new AmountConflict(`业务系统那边刚又改了金额（现在是 ${freshAmount} 元），内部这次的修改都没保存，请刷新页面看看`);
        }
        const cols = fields.map(f => f.split(" = ")[0]).filter(c => c !== "total_amount" && c !== "updated_at");
        if (cols.some(c => String(fresh[c] ?? "") !== String(before[c] ?? ""))) {
          throw new AmountConflict(`这张单刚被别人改过，内部这次的修改都没保存；客户的账单已经改成 ${storefrontAmount.amount} 元，请刷新页面看看`);
        }
      }
      // 领取前是不是「待分类、没人领」：在事务里读最新值，领取的消通知和领取一起提交或一起回滚（第32轮）
      const wasUnclaimed = isUnclaimedUnclassified(db, id);
      if (newCustomer) createOrderCustomer(db, newCustomer, auth.name || "", id);
      if (reassign) {
        const fresh = db.prepare("SELECT sub_service_type, status, responsible_person FROM orders WHERE id = ?").get(id) as { sub_service_type: string; status: string; responsible_person: string | null };
        if (fresh.sub_service_type !== UNCLASSIFIED_SUB) throw new ReassignConflict("这张单已经改派过了，请刷新页面");
        if (fresh.status === "客户取消") throw new ReassignConflict("已取消的单不能改派");
        // 管理员手选负责人时优先保存所选的人；否则按事务内最新值自动归属，失败与步骤、进度一起回滚。
        if (!ownerChanged && !fresh.responsible_person?.trim()) {
          db.prepare("UPDATE orders SET responsible_person = ? WHERE id = ?").run(auth.name, id);
          logOperation(auth.name, "修改订单", "order", id,
            `领取时自动设负责人 responsible_person: ${fresh.responsible_person || "（空）"} → ${auth.name}`,
            fresh.responsible_person ?? "", auth.name, "responsible_person");
        }
        const steps = db.prepare("SELECT id, step_order, step_name, status FROM order_steps WHERE order_id = ? ORDER BY step_order").all(id) as { id: number; step_order: number; step_name: string; status: string }[];
        const claimName = getOrderStepsWithDocs(0, UNCLASSIFIED_SUB)[1]?.name;
        const claim = steps.find(step => step.step_name === claimName);
        if (!claim) throw new ReassignConflict("找不到「确认归属」这一步，请联系管理员核对");
        const deliver = steps.find(step => step.step_name === DELIVER_STEP && step.step_order > claim.step_order);
        if (deliver) {
          if (deliver.status !== "待处理") throw new ReassignConflict("「办理并交付」已经开始办了，不能再改派；要改派，先把这一步撤回未开始");
          // 占位步骤还没开始：上面的备注挪到「确认归属」，再去掉这一步，由新业务线的流程接上
          db.prepare("UPDATE step_notes SET step_id = ? WHERE step_id = ?").run(claim.id, deliver.id);
          db.prepare("DELETE FROM step_documents WHERE step_id = ?").run(deliver.id);
          db.prepare("DELETE FROM order_steps WHERE id = ?").run(deliver.id);
        }
        db.prepare("UPDATE order_steps SET status = '已完成', completed_at = COALESCE(completed_at, datetime('now')) WHERE id = ?").run(claim.id);
        const last = (db.prepare("SELECT MAX(step_order) AS n FROM order_steps WHERE order_id = ?").get(id) as { n: number }).n;
        const insertStep = db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,status,assignee,notes,expected_days,template_version_id,public_name) VALUES (?,?,?,'待处理',?,?,?,?,?)");
        const insertDoc = db.prepare("INSERT INTO step_documents(step_id,order_id,document_name,status) VALUES (?,?,?,'pending')");
        // 新业务线模板第一步也是「方案确认」，已保留原来那步，不重复加
        getOrderStepsWithDocs(reassign.businessTypeId, reassign.subServiceType, reassign.addressType).slice(1).forEach((step, i) => {
          const inserted = insertStep.run(id, step.name, last + 1 + i, step.assignee, step.notes || "", step.expected_days ?? null, step.template_version_id ?? null, step.public_name ?? null);
          for (const name of step.docs) insertDoc.run(inserted.lastInsertRowid, id, name);
        });
      }
      db.prepare(sql).run(...values);
      // 这次填了负责人或归了业务线 = 领取：这张单发给全员的「待分类订单待领取」还没读的都标已读，补一句由谁领取
      if (wasUnclaimed && !isUnclaimedUnclassified(db, id)) {
        const owner = String((db.prepare("SELECT responsible_person FROM orders WHERE id = ?").get(id) as { responsible_person: string | null }).responsible_person ?? "").trim();
        settleUnclassifiedClaim(db, id, owner || auth.name || "");
      }
      const progressQueued = queueProgressEventsForOrder(id, db);
      // 管理员直接取消：这张单上客户待处理的取消申请一并记同意并回传（2026-10-03，规则 19）；
      // 放在进度入队之后，结果里带的才是这次取消对应的进度版本
      const approvedRequests = body.cancel === true ? approvePending(db, id, auth.name) : 0;
      const queued = progressQueued + approvedRequests;
      return { queued, order: db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Record<string, unknown> };
    }).immediate();
  } catch (error) {
    if (error instanceof AmountConflict) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof ReassignConflict) return NextResponse.json({ error: error.message + amountNote }, { status: 409 });
    console.error("[orders] 保存订单/进度事务失败:", error);
    return NextResponse.json({ error: amountNote ? `保存失败${amountNote}` : "保存失败，订单与进度均未提交，请重试" }, { status: 500 });
  }

  // HTTP 发送与事务分离；离线只影响传输，入队失败则整笔保存回滚。
  if (result.queued > 0) requestProgressFlush();
  // 改派时「确认归属」被标成已完成：跟正常点完成一样提醒接上来的那一步（2026-10-16）
  if (reassign) {
    try {
      const claimName = getOrderStepsWithDocs(0, UNCLASSIFIED_SUB)[1]?.name;
      const claim = db.prepare("SELECT step_order FROM order_steps WHERE order_id = ? AND step_name = ? ORDER BY step_order LIMIT 1").get(id, claimName) as { step_order: number } | undefined;
      if (claim) notifyNextStep(db, id, claim.step_order, auth.name || "");
    } catch (error) { console.error("[orders] 改派后下一步提醒失败:", error); }
  }
  const ownerDetail = ownerChanged ? ` responsible_person: ${previousOwner || "（空）"} → ${nextOwner}` : "";
  logOperation(auth.name, reassign ? "待分类改派" : "修改订单", "order", id,
    (reassign ? JSON.stringify(reassign) : fields.join(",")) + ownerDetail,
    ownerChanged ? previousOwner ?? "" : undefined, ownerChanged ? nextOwner : undefined, ownerChanged ? "responsible_person" : undefined);
  if (storefrontAmount) logOperation(auth.name, "改同步单金额", "order", id, `${Number(current.total_amount)} → ${storefrontAmount.amount} ${current.currency || "CNY"}（业务系统账单一起改）`);
  return NextResponse.json({ ...(auth.role === "employee" && !canViewOrderMoney(db, auth, id) ? withoutOrderMoney(result.order) : result.order), ...(reassign ? { reassign_message: `改派成功，这张单的负责人是${result.order.responsible_person}` } : {}) });
}

// DELETE /api/orders/:id
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  if (auth.role === "client") return NextResponse.json({ error: "无权限" }, { status: 403 });

  // 10-16 老板定：只有管理员能删订单，员工只能「取消订单」（删了步骤、文件、费用一起没，恢复不了）
  if (auth.role !== "admin") return NextResponse.json({ error: "只有管理员能删订单，员工请用「取消订单」" }, { status: 403 });

  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  const db = getDb();

  const existing = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!existing) return NextResponse.json({ error: "订单不存在" }, { status: 404 });

  const synchronized = Boolean((existing as { source_system?: string }).source_system) || Boolean(db.prepare(
    "SELECT 1 FROM sync_inbox WHERE internal_order_id = ? LIMIT 1"
  ).get(id));
  if (synchronized) {
    return NextResponse.json({ error: "同步订单请使用取消操作，保留来源台账与账单关联" }, { status: 409 });
  }
  // 返点已付的单要先撤销已付（2026-11-03）；没付的返点跟着单一起删
  if (hasPaidRebate(db, id)) return NextResponse.json({ error: "请先撤销已付" }, { status: 409 });
  // 删单时记下带走的收入（2026-10-15）
  const incomeNote = (db.prepare("SELECT type, amount, currency, status FROM finances WHERE order_id = ? AND type = 'income'").all(id) as { amount: number; currency: string | null; status: string }[])
    .map(f => `${f.amount} ${(f.currency || "CNY") === "THB" ? "泰铢" : "人民币"}（${f.status}）`).join("、");

  db.transaction(() => {
    db.prepare("DELETE FROM step_notes WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM step_documents WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM order_steps WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM documents WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM finances WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM certificates WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM tasks WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM agent_rebates WHERE order_id = ?").run(id);
    db.prepare("DELETE FROM orders WHERE id = ?").run(id);
  })();

  logOperation(auth.name, "删除订单", "order", id, incomeNote ? `带走收入：${incomeNote}` : undefined);
  return NextResponse.json({ success: true });
}
