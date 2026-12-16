import { orderAccessResponse } from "@/lib/order-access";
import { canClientAttachFile } from "@/lib/client-scope";
import { publicDocument, isPublicDocument } from "@/lib/client-view";
import { isClientDocumentOrderVisible as isClientOrderVisible } from "@/lib/client-scope";
import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { readJson } from "@/lib/req";
import { getDb, logOperation } from "@/lib/db";
import { queueDocumentReview, requestProgressFlush } from "@/lib/progress-sync";
import { customerDocumentDeleteError, isLiveCustomerSubmission, syncDocumentDelivery } from "@/lib/delivery-sync";
import { AWAITING_CONFIRMATION_ERROR, isAwaitingConfirmation } from "@/lib/order-confirm";
import { settleCustomerDocuments } from "@/lib/order-alerts";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });

  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  if (auth.role === "client" && !isClientOrderVisible(auth.id, auth.name, id)) {
    return NextResponse.json({ error: "无权限" }, { status: 403 });
  }
  const db = getDb();
  // live_submission：客户在客户站交来、客户还没撤回的资料（不能直接删，页面不显示删除按钮，2026-10-16）
  const rows = db.prepare("SELECT d.*, EXISTS (SELECT 1 FROM sync_documents sd WHERE sd.document_id = d.id AND sd.withdrawn = 0) AS live_submission FROM documents d WHERE d.order_id = ? ORDER BY d.created_at DESC").all(id);
  return NextResponse.json(auth.role === "client" ? rows.filter(row => isPublicDocument(row, auth.id)).map(publicDocument) : rows);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });

  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  if (auth.role === "client" && !isClientOrderVisible(auth.id, auth.name, id)) {
    return NextResponse.json({ error: "无权限" }, { status: 403 });
  }
  const db = getDb();
  const body = await readJson(req);
  const { name, file_type, direction, file_url, status } = body;
  if (!name) return NextResponse.json({ error: "请提供文档名称" }, { status: 400 });
  // 给客户的文件分类（2026-10-20 老板 2A）：现在只有「合同」，空 = 普通文件；客户自己传的不分类
  const category = isStaff(auth) && body.category === "合同" ? "合同" : "";

  if (!db.prepare("SELECT 1 FROM orders WHERE id = ?").get(id)) return NextResponse.json({ error: "订单不存在" }, { status: 404 });
  // 直接对客公开的文件会交付给客户站客户：没确认的单先确认（2026-10-19）；只是内部存档的照常加
  if (isStaff(auth) && direction === "us_to_client" && isAwaitingConfirmation(db, id)) return NextResponse.json({ error: AWAITING_CONFIRMATION_ERROR }, { status: 409 });
  if (auth.role === "client" && file_url && !canClientAttachFile(auth.id, auth.name, file_url)) {
    return NextResponse.json({ error: "请上传自己的文件，或选择已公开且有权查看的资料" }, { status: 403 });
  }
  const docStatus = auth.role === "client" ? "待审核" : status || "已审核";
  const { doc, delivered } = db.transaction(() => {
    const result = db.prepare(
      "INSERT INTO documents (order_id, name, file_type, status, direction, uploaded_by, file_url, client_author_id, publication_verified, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(id, name, file_type || "", docStatus, auth.role === "client" ? "client_to_us" : direction || "client_to_us", auth.name, file_url || "", auth.role === "client" ? auth.id : null, isStaff(auth) && direction === "us_to_client" && docStatus === "已审核" ? 1 : 0, category);
    const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(result.lastInsertRowid) as Parameters<typeof syncDocumentDelivery>[3];
    // 员工直接加的已核对公开文件：客户站同步单同时交付给客户（2026-10-03）
    return { doc, delivered: syncDocumentDelivery(db, id, undefined, doc) };
  })();
  if (delivered) requestProgressFlush();
  // 审计日志操作人以登录身份为准，不信任请求体
  logOperation(auth.name, "添加文档", "document", id);
    return NextResponse.json(auth.role === "client" ? publicDocument(doc) : doc, { status: 201 });
}

export async function DELETE(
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
  if (auth.role === "client" && !isClientOrderVisible(auth.id, auth.name, id)) {
    return NextResponse.json({ error: "无权限" }, { status: 403 });
  }
  const db = getDb();
  const body = await readJson(req);
  const { document_id } = body;

  if (!document_id) return NextResponse.json({ error: "缺少 document_id" }, { status: 400 });

  const existing = db.prepare("SELECT * FROM documents WHERE id = ? AND order_id = ?").get(document_id, id) as Parameters<typeof syncDocumentDelivery>[2];
  if (!existing) return NextResponse.json({ error: "文档不存在" }, { status: 404 });
  if (isLiveCustomerSubmission(db, document_id)) return NextResponse.json({ error: customerDocumentDeleteError((existing as { status?: string }).status) }, { status: 409 });

  // 已交付给客户站客户的文件被删：同时撤回（2026-10-03）
  const withdrawn = db.transaction(() => {
    db.prepare("DELETE FROM documents WHERE id = ?").run(document_id);
    return syncDocumentDelivery(db, id, existing, undefined);
  })();
  if (withdrawn) requestProgressFlush();
  logOperation(auth.name, "删除文档", "document", String(document_id), `订单:${id}`);
  return NextResponse.json({ success: true });
}

/** Review/publication is an explicit staff action, never inferred from a historical text author. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  const { document_id, status, direction, review_note, category } = await readJson(req);
  if (!document_id || (status === undefined && direction === undefined && category === undefined)) return NextResponse.json({ error: "请提供文档及审核动作" }, { status: 400 });
  if (category !== undefined && category !== "合同" && category !== "") return NextResponse.json({ error: "文件分类只能是合同或普通文件" }, { status: 400 });
  if (review_note !== undefined && (typeof review_note !== "string" || review_note.length > 500)) return NextResponse.json({ error: "退回原因最多 500 字" }, { status: 400 });
  if (status !== undefined && !['待审核', '已审核', '已退回'].includes(status)) return NextResponse.json({ error: "审核状态无效" }, { status: 400 });
  if (direction !== undefined && !['client_to_us', 'us_to_client'].includes(direction)) return NextResponse.json({ error: "资料方向无效" }, { status: 400 });
  const db = getDb();
  const existing = db.prepare('SELECT * FROM documents WHERE id = ? AND order_id = ?').get(document_id, id) as (Parameters<typeof syncDocumentDelivery>[2] & { status: string; direction: string; publication_verified: number }) | undefined;
  if (!existing) return NextResponse.json({ error: "文档不存在" }, { status: 404 });
  // 只改分类（标成合同 / 改回普通文件）：不算审核，没确认的单也能改；已经对客公开的，客户那边跟着换到对应分类
  if (status === undefined && direction === undefined) {
    const queuedCategory = db.transaction(() => {
      db.prepare("UPDATE documents SET category = ? WHERE id = ? AND order_id = ?").run(category, document_id, id);
      const after = db.prepare("SELECT * FROM documents WHERE id = ? AND order_id = ?").get(document_id, id) as Parameters<typeof syncDocumentDelivery>[3];
      logOperation(auth.name, "文档分类", "document", String(document_id), `订单:${id} ${category ? "标成合同" : "改回普通文件"}`);
      return syncDocumentDelivery(db, id, existing, after);
    })();
    if (queuedCategory) requestProgressFlush();
    return NextResponse.json(db.prepare('SELECT * FROM documents WHERE id = ? AND order_id = ?').get(document_id, id));
  }
  // 审核结果、对客公开都会回传客户站：没确认的单先确认（2026-10-19）
  if (isAwaitingConfirmation(db, id)) return NextResponse.json({ error: AWAITING_CONFIRMATION_ERROR }, { status: 409 });
  const nextStatus = status ?? existing.status;
  const nextDirection = direction ?? existing.direction;
  const link = db.prepare("SELECT submission_id FROM sync_documents WHERE document_id = ? LIMIT 1").get(document_id) as { submission_id: string } | undefined;
  // 一次审核会修改同一资料的其他办理单副本，先确认每张受影响订单都可访问。
  if (link && status !== undefined && nextStatus !== existing.status && auth.role === "employee") {
    const affected = db.prepare("SELECT DISTINCT d.order_id FROM documents d JOIN sync_documents sd ON sd.document_id = d.id WHERE sd.submission_id = ?").all(link.submission_id) as { order_id: string }[];
    for (const row of affected) {
      const denied = orderAccessResponse(db, auth, row.order_id);
      if (denied) return denied;
    }
  }
  const queued = db.transaction(() => {
    db.prepare('UPDATE documents SET status = ?, direction = ?, publication_verified = ? WHERE id = ? AND order_id = ?')
      .run(nextStatus, nextDirection, nextStatus === '已审核' && nextDirection === 'us_to_client' && (direction === 'us_to_client' || existing.publication_verified === 1) ? 1 : 0, document_id, id);
    // 资料打通（2026-10-03）：客户站送来的资料审核后，同一份的其他副本跟着变，结果（含退回原因）回传客户站
    let review = false;
    if (link && status !== undefined && nextStatus !== existing.status) {
      db.prepare("UPDATE documents SET status = ? WHERE id IN (SELECT document_id FROM sync_documents WHERE submission_id = ?) AND id <> ?").run(nextStatus, link.submission_id, document_id);
      review = queueDocumentReview(db, link.submission_id, nextStatus, String(review_note || ""));
      // 客户站送来的资料审核通过或退回 = 有人处理了：这张客户单的「客户提交了资料」全员通知里没读的标已读（第32轮，同一事务）
      if (nextStatus !== "待审核") {
        const source = db.prepare("SELECT source_order_no FROM sync_documents WHERE document_id = ? LIMIT 1").get(document_id) as { source_order_no: string } | undefined;
        if (source?.source_order_no) settleCustomerDocuments(db, source.source_order_no, auth.name || "", (existing as { created_at?: string }).created_at);
      }
    }
    // 对客公开状态变化：客户站同步单交付或撤回（2026-10-03）
    const after = db.prepare("SELECT * FROM documents WHERE id = ? AND order_id = ?").get(document_id, id) as Parameters<typeof syncDocumentDelivery>[3];
    if (syncDocumentDelivery(db, id, existing, after)) review = true;
    logOperation(auth.name, "审核资料", "document", String(document_id), `订单:${id} 状态:${nextStatus} 方向:${nextDirection}${review_note ? ` 原因:${String(review_note).slice(0, 100)}` : ""}`);
    return review;
  })();
  if (queued) requestProgressFlush();
  return NextResponse.json(db.prepare('SELECT * FROM documents WHERE id = ? AND order_id = ?').get(document_id, id));
}
