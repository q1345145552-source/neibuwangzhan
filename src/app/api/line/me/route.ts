import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { getDb, logOperation } from "@/lib/db";
import { addFriendUrl, createBindCode, lineConfig, lineReady } from "@/lib/line";

// 当前登录员工自己的 LINE 绑定：查看状态 / 拿绑定码 / 解绑。

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });
  const db = getDb();
  const cfg = lineConfig(db);
  const link = db.prepare("SELECT bound_at FROM line_links WHERE employee_id=?").get(auth.id) as { bound_at: string } | undefined;
  return NextResponse.json({
    available: lineReady(cfg) && !!cfg.secret, bound: !!link, bound_at: link?.bound_at ?? null,
    oa_id: cfg.oaId, add_friend_url: addFriendUrl(cfg.oaId),
  }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });
  const db = getDb();
  const cfg = lineConfig(db);
  if (!lineReady(cfg) || !cfg.secret) return NextResponse.json({ error: "LINE 提醒还没开通，请联系管理员" }, { status: 409 });
  return NextResponse.json(createBindCode(db, auth.id), { headers: { "Cache-Control": "private, no-store" } });
}

export async function DELETE(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });
  const removed = getDb().prepare("DELETE FROM line_links WHERE employee_id=?").run(auth.id).changes;
  if (removed) logOperation(auth.name, "解绑 LINE", "line", auth.name);
  return NextResponse.json({ success: true });
}
