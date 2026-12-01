import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/auth";
import { getDb, logOperation } from "@/lib/db";
import { readJson } from "@/lib/req";
import { addFriendUrl, DEFAULT_APP_URL, lineConfig, lineReady, LINE_SETTING_KEYS, pushLine, setLineSetting } from "@/lib/line";

// 管理员：LINE 配置（密钥只回打码）、谁绑定了、本月推送量；发测试消息给自己。

const mask = (v: string) => (!v ? "" : v.length <= 4 ? "****" : "****" + v.slice(-4));

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
  const db = getDb();
  const cfg = lineConfig(db);
  const staff = db.prepare(`SELECT e.id, e.name, e.role, l.bound_at FROM employees e LEFT JOIN line_links l ON l.employee_id=e.id
    WHERE e.role IN ('admin','employee') AND e.status NOT IN ('离职','停薪留职') AND e.name<>'' ORDER BY l.bound_at IS NULL, e.role, e.name`).all();
  const month = db.prepare(`SELECT COALESCE(SUM(ok),0) ok, COALESCE(SUM(1-ok),0) failed FROM line_push_log
    WHERE created_at >= datetime('now','start of month')`).get() as { ok: number; failed: number };
  const lastError = db.prepare("SELECT error, created_at FROM line_push_log WHERE ok=0 ORDER BY id DESC LIMIT 1").get() ?? null;
  return NextResponse.json({
    enabled: cfg.enabled, ready: lineReady(cfg) && !!cfg.secret,
    has_secret: !!cfg.secret, secret_masked: mask(cfg.secret), has_token: !!cfg.token, token_masked: mask(cfg.token),
    oa_id: cfg.oaId, app_url: cfg.appUrl, add_friend_url: addFriendUrl(cfg.oaId),
    webhook_url: `${cfg.appUrl || DEFAULT_APP_URL}/api/external/line/webhook`,
    staff, month, last_error: lastError,
  }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function PATCH(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
  const body = await readJson(req);
  const db = getDb();
  const changed: string[] = [];
  if (typeof body.enabled === "boolean") { setLineSetting(db, LINE_SETTING_KEYS.enabled, body.enabled ? "1" : "0"); changed.push(`开关=${body.enabled ? "开" : "关"}`); }
  // 密钥留空 = 不覆盖已保存的
  if (typeof body.channel_secret === "string" && body.channel_secret.trim()) { setLineSetting(db, LINE_SETTING_KEYS.secret, body.channel_secret.trim()); changed.push("channel secret"); }
  if (typeof body.access_token === "string" && body.access_token.trim()) { setLineSetting(db, LINE_SETTING_KEYS.token, body.access_token.trim()); changed.push("access token"); }
  if (typeof body.oa_id === "string") { setLineSetting(db, LINE_SETTING_KEYS.oaId, body.oa_id.trim()); changed.push("官方账号 ID"); }
  if (typeof body.app_url === "string") {
    const url = body.app_url.trim().replace(/\/+$/, "");
    if (url && !/^https:\/\/[^\s/]+$/.test(url)) return NextResponse.json({ error: "系统网址要以 https:// 开头，只写域名，例如 https://xiangtai.store" }, { status: 400 });
    setLineSetting(db, LINE_SETTING_KEYS.appUrl, url); changed.push("系统网址");
  }
  if (!changed.length) return NextResponse.json({ error: "没有要保存的内容" }, { status: 400 });
  logOperation(auth.name, "修改 LINE 设置", "setting", "line", changed.join("、"));
  return NextResponse.json({ success: true });
}

// POST {action:"test"}：给自己发一条测试消息
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
  const body = await readJson(req);
  if (body.action !== "test") return NextResponse.json({ error: "未知操作" }, { status: 400 });
  const db = getDb();
  const cfg = lineConfig(db);
  if (!cfg.token) return NextResponse.json({ error: "还没填 access token" }, { status: 409 });
  const link = db.prepare("SELECT line_user_id FROM line_links WHERE employee_id=?").get(auth.id) as { line_user_id: string } | undefined;
  if (!link) return NextResponse.json({ error: "你自己还没绑定 LINE，先在上面「绑定我的 LINE」绑定" }, { status: 409 });
  const result = await pushLine(db, cfg, { id: auth.id, userId: link.line_user_id }, "line_test", `✅ 测试消息：系统可以给你发 LINE 了。\n${cfg.appUrl}/boss-today`);
  return result.ok ? NextResponse.json({ success: true }) : NextResponse.json({ error: `发送失败：${result.error}` }, { status: 502 });
}
