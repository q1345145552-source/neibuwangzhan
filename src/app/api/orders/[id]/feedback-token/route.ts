import { orderAccessResponse } from "@/lib/order-access";
import { NextRequest, NextResponse } from "next/server";
import { getDb, logOperation } from "@/lib/db";
import { verifyAuth, isStaff } from "@/lib/auth";
import crypto from "crypto";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM orders WHERE id = ?").get(id)) return NextResponse.json({ error: "订单不存在" }, { status: 404 });

  const existing = db.prepare("SELECT * FROM feedback_tokens WHERE order_id = ?").get(id) as { token: string; submitted: number } | undefined;
  if (existing) {
    return NextResponse.json({
      token: existing.token,
      link: `${req.headers.get('x-forwarded-proto') || 'http'}://${req.headers.get('host') || 'localhost:3000'}/feedback/${existing.token}`,
    });
  }

  const token = crypto.randomBytes(16).toString("hex");
  db.prepare("INSERT INTO feedback_tokens (token, order_id) VALUES (?, ?)").run(token, id);
  logOperation(auth.name, "生成反馈链接", "feedback_token", String(id), token);
  return NextResponse.json({ token, link: `${req.headers.get('x-forwarded-proto') || 'http'}://${req.headers.get('host') || 'localhost:3000'}/feedback/${token}` }, { status: 201 });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  const { id } = await params;
  const denied = orderAccessResponse(getDb(), auth, id);
  if (denied) return denied;
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM orders WHERE id = ?").get(id)) return NextResponse.json({ error: "订单不存在" }, { status: 404 });

  const existing = db.prepare("SELECT * FROM feedback_tokens WHERE order_id = ?").get(id) as { token: string; submitted: number } | undefined;
  if (!existing) return NextResponse.json({ link: null, submitted: false });

  const feedback = db.prepare(
    "SELECT overall, attitude, speed, professionalism, comment FROM client_feedback WHERE order_id = ? ORDER BY created_at DESC LIMIT 1"
  ).get(id) as { overall: number; attitude: number; speed: number; professionalism: number; comment: string } | undefined;
  return NextResponse.json({
    token: existing.token,
    link: `${req.headers.get('x-forwarded-proto') || 'http'}://${req.headers.get('host') || 'localhost:3000'}/feedback/${existing.token}`,
    submitted: Boolean(existing.submitted),
    overall: feedback?.overall || 0,
    attitude: feedback?.attitude || 0,
    speed: feedback?.speed || 0,
    professionalism: feedback?.professionalism || 0,
    comment: feedback?.comment || "",
  });
}
