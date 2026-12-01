import { NextRequest, NextResponse } from "next/server";
import { getDb, logOperation } from "@/lib/db";
import { BIND_CODE_RE, consumeBindCode, lineConfig, replyLine, unlinkByLineUser, verifyLineSignature } from "@/lib/line";

/**
 * LINE Messaging API webhook（公开地址，靠 X-Line-Signature 验签，不走登录）。
 * 只处理两件事：员工发来 6 位绑定码 → 绑定；有人取消好友 → 解绑。
 * 其他消息（包括客户聊天）一概不回复、不记录，避免干扰官方账号的正常客服对话。
 */
type LineEvent = {
  type: string; replyToken?: string;
  source?: { type?: string; userId?: string };
  message?: { type?: string; text?: string };
};

export async function POST(req: NextRequest) {
  const raw = await req.text();
  const db = getDb();
  const cfg = lineConfig(db);
  if (!verifyLineSignature(cfg.secret, raw, req.headers.get("x-line-signature"))) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }
  let events: LineEvent[] = [];
  try { events = (JSON.parse(raw) as { events?: LineEvent[] }).events ?? []; } catch { return NextResponse.json({ ok: true }); }

  for (const event of events) {
    const userId = event.source?.type === "user" ? event.source.userId : undefined;
    if (!userId) continue;
    if (event.type === "unfollow") { unlinkByLineUser(db, userId); continue; }
    if (event.type !== "message" || event.message?.type !== "text") continue;
    const text = (event.message.text || "").trim().toUpperCase();
    if (!BIND_CODE_RE.test(text)) continue; // 不是绑定码：不理会
    const bound = consumeBindCode(db, text, userId);
    if (bound) logOperation(bound.name, "绑定 LINE", "line", bound.name, "通过官方账号绑定码");
    if (event.replyToken && cfg.token) {
      await replyLine(cfg, event.replyToken, bound
        ? `ผูกบัญชีสำเร็จ ✅ ${bound.name}\n绑定成功！之后系统的提醒会发到这里。`
        : "รหัสไม่ถูกต้องหรือหมดอายุ กรุณาขอรหัสใหม่ในระบบ\n绑定码不对或已过期，请在系统「设置」里重新获取。");
    }
  }
  return NextResponse.json({ ok: true });
}
