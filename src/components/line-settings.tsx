"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Save, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fetchWithAuth } from "@/lib/api";
import { toThaiTime } from "@/lib/utils";

type Me = { available: boolean; bound: boolean; bound_at: string | null; oa_id: string; add_friend_url: string };

function useLineMe() {
  const [me, setMe] = useState<Me | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetchWithAuth("/api/line/me");
      if (res.ok) setMe(await res.json());
    } catch { /* 未登录等情况：不显示 */ }
  }, []);
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);
  return { me, reload: load };
}

const card = "flex flex-col gap-4 rounded-xl border border-[var(--border)] bg-[var(--card)] p-6";
const msgClass = (ok: boolean) => `rounded-md px-3 py-2 text-xs ${ok
  ? "bg-[color-mix(in_oklch,var(--success),var(--background)_88%)] text-[var(--success)]"
  : "bg-[color-mix(in_oklch,var(--destructive),var(--background)_90%)] text-[var(--destructive)]"}`;

/** 每个员工自己的 LINE 绑定（泰中双语） */
export function LineBindCard() {
  const { me, reload } = useLineMe();
  const [code, setCode] = useState<{ code: string; expires_at: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // 拿到绑定码后每 5 秒查一次是否已绑定，绑定成功自动刷新
  useEffect(() => {
    if (!code || me?.bound) return;
    const t = setInterval(() => void reload(), 5000);
    return () => clearInterval(t);
  }, [code, me?.bound, reload]);

  if (!me) return null;
  const getCode = async () => {
    setBusy(true); setMsg(null);
    try {
      const res = await fetchWithAuth("/api/line/me", { method: "POST" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "获取失败");
      setCode(body);
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : "获取失败" }); }
    finally { setBusy(false); }
  };
  const unbind = async () => {
    setBusy(true); setMsg(null);
    try { await fetchWithAuth("/api/line/me", { method: "DELETE" }); setCode(null); await reload(); setMsg({ ok: true, text: "已解绑 / ยกเลิกแล้ว" }); }
    finally { setBusy(false); }
  };

  return <div className={card}>
    <div>
      <h3 className="text-sm font-medium text-[var(--foreground)]">LINE 提醒 · แจ้งเตือนทาง LINE</h3>
      <p className="mt-1 text-xs text-[var(--muted-foreground)]">
        绑定后，每天早上的待办、下班前没交日报、老板派给你的新任务，都会发到你的 LINE。<br />
        ผูกบัญชีแล้ว ระบบจะส่งงานประจำวัน การเตือนส่งรายงาน และงานใหม่ไปที่ LINE ของคุณ
      </p>
    </div>
    {!me.available ? <p className="text-xs text-[var(--muted-foreground)]">管理员还没开通 LINE 提醒 / ผู้ดูแลยังไม่ได้เปิดใช้งาน</p>
      : me.bound ? <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-[var(--success)]">✅ 已绑定 / ผูกแล้ว{me.bound_at ? `（${toThaiTime(me.bound_at)}）` : ""}</span>
        <Button size="sm" variant="ghost" onClick={() => void unbind()} disabled={busy}>解绑 / ยกเลิก</Button>
      </div>
      : <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm">
        <li>
          加公司 LINE 官方账号为好友 / เพิ่มเพื่อน LINE ของบริษัท
          {me.add_friend_url ? <> ： <a href={me.add_friend_url} target="_blank" rel="noopener noreferrer" className="font-medium text-[var(--primary)] underline">{me.oa_id}</a></> : null}
        </li>
        <li>
          {code ? <>把这个绑定码发给官方账号 / ส่งรหัสนี้ในแชท：
            <span className="ml-2 select-all rounded-md bg-[var(--muted)] px-3 py-1 font-mono text-lg font-semibold tracking-widest">{code.code}</span>
            <span className="mt-1 block text-xs text-[var(--muted-foreground)]">30 分钟内有效，发送后这里会自动变成「已绑定」/ ใช้ได้ 30 นาที</span>
          </> : <Button size="sm" onClick={() => void getCode()} disabled={busy}>获取绑定码 / ขอรหัส</Button>}
        </li>
      </ol>}
    {msg && <p className={msgClass(msg.ok)}>{msg.text}</p>}
  </div>;
}

/** 首页小提示：开通了 LINE 但自己还没绑定时显示 */
export function LineBindBanner() {
  const { me } = useLineMe();
  if (!me?.available || me.bound) return null;
  return <Link href="/settings" className="block rounded-lg border border-[var(--primary)]/30 bg-[var(--primary)]/5 px-4 py-3 text-sm hover:bg-[var(--primary)]/10">
    📱 绑定 LINE，每天的待办和提醒直接发到手机 → 去设置<br />
    <span className="text-xs text-[var(--muted-foreground)]">ผูก LINE เพื่อรับการแจ้งเตือนงานทุกวัน → ไปที่ตั้งค่า</span>
  </Link>;
}

type Admin = {
  enabled: boolean; ready: boolean; has_secret: boolean; secret_masked: string; has_token: boolean; token_masked: string;
  oa_id: string; app_url: string; add_friend_url: string; webhook_url: string;
  staff: { id: number; name: string; role: string; bound_at: string | null }[];
  month: { ok: number; failed: number }; last_error: { error: string; created_at: string } | null;
};

/** 管理员：填 LINE 配置、看谁绑定了、发测试 */
export function LineAdminCard() {
  const [data, setData] = useState<Admin | null>(null);
  const [secret, setSecret] = useState("");
  const [token, setToken] = useState("");
  const [oaId, setOaId] = useState("");
  const [appUrl, setAppUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await fetchWithAuth("/api/line/settings");
    if (!res.ok) return;
    const body = await res.json() as Admin;
    setData(body); setOaId(body.oa_id); setAppUrl(body.app_url);
  }, []);
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);
  if (!data) return null;

  const save = async (extra: Record<string, unknown> = {}) => {
    setBusy(true); setMsg(null);
    try {
      const res = await fetchWithAuth("/api/line/settings", { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel_secret: secret, access_token: token, oa_id: oaId, app_url: appUrl, ...extra }) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "保存失败");
      setSecret(""); setToken(""); setMsg({ ok: true, text: "已保存" }); await load();
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : "保存失败" }); }
    finally { setBusy(false); }
  };
  const test = async () => {
    setBusy(true); setMsg(null);
    try {
      const res = await fetchWithAuth("/api/line/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "test" }) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "发送失败");
      setMsg({ ok: true, text: "测试消息已发出，看看你的 LINE" });
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : "发送失败" }); }
    finally { setBusy(false); await load(); }
  };
  const bound = data.staff.filter(s => s.bound_at).length;

  return <div className={card}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="text-sm font-medium text-[var(--foreground)]">LINE 官方账号（管理员）</h3>
        <p className="mt-1 text-xs text-[var(--muted-foreground)]">工作日 08:30 老板早报 + 员工待办，17:30 没交日报提醒，派待办/工单即时通知。没开时什么都不发。</p>
      </div>
      <Button size="sm" variant={data.enabled ? "outline" : "default"} disabled={busy || (!data.enabled && !(data.has_secret && data.has_token))}
        onClick={() => void save({ enabled: !data.enabled })}>{data.enabled ? "关闭推送" : "开启推送"}</Button>
    </div>
    <p className="text-xs">状态：{data.enabled ? (data.ready ? "✅ 推送中" : "⚠️ 已开启但缺少密钥") : "未开启"} · 本月已发 {data.month.ok} 条{data.month.failed ? `，失败 ${data.month.failed} 条` : ""}</p>
    {data.last_error && <p className="text-xs text-[var(--destructive)] [overflow-wrap:anywhere]">最近一次失败（{toThaiTime(data.last_error.created_at)}）：{data.last_error.error}</p>}
    <div className="flex max-w-md flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm font-medium">Channel secret</Label>
        <Input type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)} className="h-9"
          placeholder={data.has_secret ? `已保存：${data.secret_masked}（输入新的覆盖）` : "LINE Developers → Basic settings"} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm font-medium">Channel access token（长期）</Label>
        <Input type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} className="h-9"
          placeholder={data.has_token ? `已保存：${data.token_masked}（输入新的覆盖）` : "LINE Developers → Messaging API → Issue"} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm font-medium">官方账号 ID</Label>
        <Input value={oaId} onChange={e => setOaId(e.target.value)} className="h-9" placeholder="例如 @123abcde（员工加好友用）" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm font-medium">系统网址</Label>
        <Input value={appUrl} onChange={e => setAppUrl(e.target.value)} className="h-9" placeholder="https://xiangtai.store" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label className="text-sm font-medium">Webhook URL（复制到 LINE Developers）</Label>
        <code className="select-all rounded-md bg-[var(--muted)] px-2 py-1.5 text-xs [overflow-wrap:anywhere]">{data.webhook_url}</code>
      </div>
      {msg && <p className={msgClass(msg.ok)}>{msg.text}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void save()} disabled={busy}><Save className="size-3.5" />{busy ? "处理中..." : "保存"}</Button>
        <Button size="sm" variant="outline" onClick={() => void test()} disabled={busy || !data.has_token}><Send className="size-3.5" />给我发条测试</Button>
      </div>
    </div>
    <div>
      <p className="text-xs font-medium">已绑定 {bound}/{data.staff.length} 人</p>
      <ul className="mt-1 flex flex-wrap gap-1.5">
        {data.staff.map(s => <li key={s.id} className={`rounded px-2 py-0.5 text-xs ${s.bound_at ? "bg-[var(--success)]/15 text-[var(--success)]" : "bg-[var(--muted)] text-[var(--muted-foreground)]"}`}>{s.name}{s.bound_at ? " ✓" : ""}</li>)}
      </ul>
    </div>
  </div>;
}
