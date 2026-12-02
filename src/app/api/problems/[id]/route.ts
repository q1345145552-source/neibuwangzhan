import { orderAccessResponse } from "@/lib/order-access";
import { problemOrderProjection } from "@/lib/order-entry-access";
import { publishBossSubmission } from "@/lib/boss-submissions";
import { retireProblemTodo, syncProblemTodo } from "@/lib/submission-todos";
import { NextRequest, NextResponse } from "next/server";
import { getDb, logOperation, sendNotification } from "@/lib/db";
import { verifyAuth, isStaff } from "@/lib/auth";
import { readJson } from "@/lib/req";
import { validateEnums } from "@/lib/enums";
import { existsSync, unlinkSync } from "fs";
import path from "path";
import os from "os";
import { uploadsDir } from "@/lib/uploads";

const UPLOAD_DIRS = [uploadsDir, path.join(os.tmpdir(), "xiangtai-uploads")];

/** 从 /api/files/xxx 地址解析出文件名并删除磁盘文件 */
function deleteDiskFile(url: string): void {
  const m = (url || "").match(/\/api\/files\/([A-Za-z0-9._-]+)/);
  if (!m) return;
  const base = path.basename(m[1]);
  for (const dir of UPLOAD_DIRS) {
    const fp = path.join(dir, base);
    if (existsSync(fp)) {
      try { unlinkSync(fp); } catch (e) { console.error("[问题附件] 删除磁盘文件失败", fp, e); }
    }
  }
}

// GET /api/problems/:id — 问题详情（含跟进记录，按时间倒序）
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });

  const { id } = await params;
  const db = getDb();
  const problem = db.prepare("SELECT * FROM problems WHERE id = ?").get(id);
  if (!problem) return NextResponse.json({ error: "问题不存在" }, { status: 404 });

  const followUps = db.prepare(
    "SELECT * FROM problem_follow_ups WHERE problem_id = ? ORDER BY created_at DESC, id DESC"
  ).all(id);

  const attachments = db.prepare(
    "SELECT * FROM problem_attachments WHERE problem_id = ? ORDER BY created_at DESC, id DESC"
  ).all(id);

  const deadlineHistory = db.prepare(
    "SELECT * FROM problem_deadline_history WHERE problem_id = ? ORDER BY created_at DESC, id DESC"
  ).all(id);

  return NextResponse.json({ ...(problemOrderProjection(db, auth, problem) as object), follow_ups: followUps, attachments, deadline_history: deadlineHistory });
}

// PATCH /api/problems/:id — 状态流转
// 待处理 ↔ 跟进中；跟进中 → 老板验收（负责人标已解决，必须填解决说明）
// 老板验收 → 已解决（只有老板能验收，真正关闭并记解决时间）；老板验收 → 跟进中（老板退回）
// 待处理/跟进中/老板验收 → 搁置（必须填搁置原因）；搁置 → 跟进中（重新激活）
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });

  const { id } = await params;
  const body = await readJson(req);
  const db = getDb();
  const problem = db.prepare("SELECT assignee, status, problem_number FROM problems WHERE id = ?").get(id) as { assignee: string; status: string; problem_number: string } | undefined;
  if (!problem) return NextResponse.json({ error: "问题不存在" }, { status: 404 });

  const isAdmin = auth.role === "admin";
  const isAssignee = auth.name === problem.assignee;
  if (!isAdmin && !isAssignee) {
    return NextResponse.json({ error: "只有负责人或管理员能操作" }, { status: 403 });
  }

  const { status, resolve_note, suspend_reason, order_id } = body;

  // 关联/修改关联订单：请求只带 order_id（不触发状态流转，跟进过程中随时可加可改）
  if (order_id !== undefined) {
    const target = typeof order_id === "string" ? order_id.trim() : "";
    if (target) {
      const denied = orderAccessResponse(db, auth, target); if (denied) return denied;
      const order = db.prepare("SELECT id FROM orders WHERE id = ?").get(target);
      if (!order) return NextResponse.json({ error: "订单不存在" }, { status: 400 });
    }
    db.prepare(
      "UPDATE problems SET order_id = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(target, id);
    logOperation(auth.name, target ? "关联订单" : "取消关联订单", "problem", String(id), target || "无");
    const linked = db.prepare("SELECT * FROM problems WHERE id = ?").get(id);
    return NextResponse.json(problemOrderProjection(db, auth, linked));
  }

  // 编辑模式：请求不带 status（状态流转）时，按编辑处理，可改 公司名/描述/类型/来源/负责人/紧急程度/截止日期/客户需求
  if (status === undefined) {
    const { company_name, description, problem_type, source, assignee, priority, deadline, customer_requirement } = body;
    if (!company_name?.trim()) return NextResponse.json({ error: "请填写公司名" }, { status: 400 });
    if (!description?.trim()) return NextResponse.json({ error: "请填写问题描述" }, { status: 400 });
    if (!assignee?.trim()) return NextResponse.json({ error: "请选择负责人" }, { status: 400 });
    if (!source?.trim()) return NextResponse.json({ error: "请选择来源" }, { status: 400 });
    if (deadline !== undefined && typeof deadline !== "string") return NextResponse.json({ error: "截止日期格式无效" }, { status: 400 });

    const enumErr = validateEnums({
      "problems.problem_type": problem_type,
      "problems.priority": priority,
      "problems.source": source,
    });
    if (enumErr) return NextResponse.json({ error: enumErr }, { status: 400 });

    return db.transaction(() => {
      // 事务内读取最新日期和负责人，连续/并发编辑也能记录真实的前后值。
      const current = db.prepare("SELECT assignee, deadline FROM problems WHERE id = ?").get(id) as { assignee: string; deadline: string | null } | undefined;
      if (!current) return NextResponse.json({ error: "问题不存在" }, { status: 404 });
      if (!isAdmin && current.assignee !== auth.name) return NextResponse.json({ error: "只有负责人或管理员能操作" }, { status: 403 });
      const oldDeadline = current.deadline || "";
      const newDeadline = deadline === undefined ? oldDeadline : deadline.trim();
      db.prepare(
        "UPDATE problems SET company_name = ?, description = ?, problem_type = ?, source = ?, assignee = ?, priority = ?, deadline = ?, customer_requirement = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(
        company_name.trim(),
        description.trim(),
        problem_type || "税务问题",
        source.trim(),
        assignee.trim(),
        priority || "普通",
        newDeadline,
        customer_requirement || "",
        id
      );
      if (newDeadline !== oldDeadline) {
        db.prepare("INSERT INTO problem_deadline_history (problem_id, old_deadline, new_deadline, changed_by) VALUES (?, ?, ?, ?)")
          .run(id, oldDeadline, newDeadline, auth.name);
      }
      syncProblemTodo(db, Number(id));
      logOperation(auth.name, "编辑问题", "problem", String(id));
      const edited = db.prepare("SELECT * FROM problems WHERE id = ?").get(id);
      return NextResponse.json(problemOrderProjection(db, auth, edited));
    }).immediate();
  }

  const validStatuses = ["待处理", "跟进中", "已解决", "老板验收", "搁置"];
  if (!status || !validStatuses.includes(status)) {
    return NextResponse.json({ error: "无效的状态" }, { status: 400 });
  }

  const current = problem.status;
  // 老板专用操作：验收（→已解决）、退回（老板验收→跟进中）
  const isAccept = status === "已解决";
  const isReject = status === "跟进中" && current === "老板验收";
  if ((isAccept || isReject) && !isAdmin) {
    return NextResponse.json({ error: "只有老板能验收或退回" }, { status: 403 });
  }

  if (isAccept) {
    // 老板验收：待老板验收 → 已解决（真正关闭，记解决时间）
    if (current !== "老板验收") {
      return NextResponse.json({ error: "只有待老板验收的问题才能验收" }, { status: 400 });
    }
    const accepted = db.transaction(() => {
      const saved = db.prepare(
        "UPDATE problems SET status = '已解决', resolved_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status='老板验收'"
      ).run(id);
      if (!saved.changes) return false;
      syncProblemTodo(db, Number(id));
      if (problem.assignee) sendNotification("problem_accepted", "问题验收通过", `问题 ${problem.problem_number} 已通过老板验收`, problem.assignee, String(id), "problem");
      return true;
    }).immediate();
    if (!accepted) return NextResponse.json({ error: "问题状态已变化，请刷新后重试" }, { status: 409 });
    logOperation(auth.name, "老板验收问题", "problem", String(id));
  } else if (isReject) {
    // 老板退回：待老板验收 → 跟进中（负责人继续处理）
    const rejected = db.transaction(() => {
      const saved = db.prepare(
        "UPDATE problems SET status = '跟进中', updated_at = datetime('now') WHERE id = ? AND status='老板验收'"
      ).run(id);
      if (!saved.changes) return false;
      syncProblemTodo(db, Number(id));
      if (problem.assignee) sendNotification("problem_rejected", "问题被退回", `问题 ${problem.problem_number} 被老板退回，请继续跟进`, problem.assignee, String(id), "problem");
      return true;
    }).immediate();
    if (!rejected) return NextResponse.json({ error: "问题状态已变化，请刷新后重试" }, { status: 409 });
    logOperation(auth.name, "老板退回问题", "problem", String(id));
  } else if (status === "老板验收") {
    // 负责人标记已解决：跟进中 → 待老板验收（必须填解决说明）
    if (current !== "跟进中") {
      return NextResponse.json({ error: "只有跟进中的问题才能标记已解决" }, { status: 400 });
    }
    if (!resolve_note?.trim()) {
      return NextResponse.json({ error: "请填写解决说明" }, { status: 400 });
    }
    const submitted = db.transaction(() => {
      const saved = db.prepare(
        "UPDATE problems SET status = '老板验收', resolve_note = ?, updated_at = datetime('now') WHERE id = ? AND status = '跟进中'"
      ).run(resolve_note.trim(), id);
      if (saved.changes) {
        publishBossSubmission(db, "problem", Number(id), problem.assignee, `解决了问题 ${problem.problem_number}，等待验收：${resolve_note.trim()}`);
        syncProblemTodo(db, Number(id));
      }
      return saved.changes;
    })();
    if (!submitted) return NextResponse.json({ error: "问题状态已变化，请刷新后重试" }, { status: 409 });
    logOperation(auth.name, "标记问题已解决（待老板验收）", "problem", String(id), resolve_note.trim());
  } else if (status === "搁置") {
    // 搁置：必须填搁置原因（已解决/搁置中不可再搁置）
    if (current === "已解决" || current === "搁置") {
      return NextResponse.json({ error: "当前状态不能搁置" }, { status: 400 });
    }
    if (!suspend_reason?.trim()) {
      return NextResponse.json({ error: "请填写搁置原因" }, { status: 400 });
    }
    db.transaction(() => {
      db.prepare(
        "UPDATE problems SET status = '搁置', suspend_reason = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(suspend_reason.trim(), id);
      syncProblemTodo(db, Number(id));
    }).immediate();
    logOperation(auth.name, "搁置问题", "problem", String(id), suspend_reason.trim());
  } else if (status === "跟进中") {
    // 开始处理（待处理→跟进中）或 重新激活（搁置→跟进中）
    if (current !== "待处理" && current !== "搁置") {
      return NextResponse.json({ error: "当前状态不能转为跟进中" }, { status: 400 });
    }
    db.prepare(
      "UPDATE problems SET status = '跟进中', updated_at = datetime('now') WHERE id = ?"
    ).run(id);
    logOperation(auth.name, current === "搁置" ? "重新激活问题" : "开始处理问题", "problem", String(id));
  } else if (status === "待处理") {
    // 改回待处理：跟进中 → 待处理
    if (current !== "跟进中") {
      return NextResponse.json({ error: "当前状态不能改回待处理" }, { status: 400 });
    }
    db.prepare(
      "UPDATE problems SET status = '待处理', updated_at = datetime('now') WHERE id = ?"
    ).run(id);
    logOperation(auth.name, "问题改回待处理", "problem", String(id));
  }

  const updated = db.prepare("SELECT * FROM problems WHERE id = ?").get(id);
  return NextResponse.json(problemOrderProjection(db, auth, updated));
}

// DELETE /api/problems/:id — 删除问题（仅负责人/管理员，仅已解决/搁置状态）
// 级联删除跟进记录 + 附件（含磁盘文件），不留孤儿数据
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });

  const { id } = await params;
  const db = getDb();
  const problem = db.prepare("SELECT assignee, status FROM problems WHERE id = ?").get(id) as { assignee: string; status: string } | undefined;
  if (!problem) return NextResponse.json({ error: "问题不存在" }, { status: 404 });

  // 权限：只有负责人或管理员能删除
  if (auth.role !== "admin" && auth.name !== problem.assignee) {
    return NextResponse.json({ error: "只有负责人或管理员能删除问题" }, { status: 403 });
  }

  // 状态限制：只有已解决/搁置能删除
  if (problem.status !== "已解决" && problem.status !== "搁置") {
    return NextResponse.json({ error: "当前状态不能删除，只有已解决或搁置的问题能删除" }, { status: 400 });
  }

  // 先取出所有附件的磁盘文件地址，删除记录后一并清磁盘
  const attachments = db.prepare("SELECT url FROM problem_attachments WHERE problem_id = ?").all(id) as { url: string }[];

  db.transaction(() => {
    retireProblemTodo(db, Number(id));
    db.prepare("DELETE FROM problem_follow_ups WHERE problem_id = ?").run(id);
    db.prepare("DELETE FROM problem_attachments WHERE problem_id = ?").run(id);
    db.prepare("DELETE FROM problems WHERE id = ?").run(id);
  })();

  for (const a of attachments) deleteDiskFile(a.url);
  logOperation(auth.name, "删除问题", "problem", String(id));
  return NextResponse.json({ success: true });
}
