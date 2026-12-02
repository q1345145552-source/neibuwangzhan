"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import { Plus, FileText, ClipboardList, Search, ArrowLeft } from "lucide-react";
import { fetchOrders, fetchBusinessTypes, orderStatusLabel, orderStatusClass } from "@/lib/api";
import type { Order, BusinessType } from "@/lib/api";
import { cn, toThaiTime, formatCurrency } from "@/lib/utils";
import { productDescription } from "@/lib/order-product";
import { useAuth } from "@/components/auth-provider";
import { isMyOrder, type OrderScope } from "@/lib/order-list-filters";
import { Button } from "@/components/ui/button";

interface BusinessLinePageProps {
  businessKey: string;
  label: string;
  accentHue: number;
  description: string;
  subServiceType?: string;
  /** 只列这几种具体服务的单（"" 表示没选具体服务的老单）；给了就不看 subServiceType（2026-10-15） */
  subServiceTypes?: string[];
}

const accentStyles = (hue: number) => ({
  accentBorder: `border-[color-mix(in_oklch,oklch(0.55_0.14_${hue}),var(--background)_70%)]`,
});

export function BusinessLinePage({ businessKey, label, accentHue, description, subServiceType, subServiceTypes }: BusinessLinePageProps) {
  const { user } = useAuth();
  const [scope, setScope] = useState<OrderScope>(() => user?.role === "employee" ? "mine" : "all");
  // 用字符串当依赖：传数组时每次渲染都是新数组，直接放进依赖会反复拉数据
  const subKey = subServiceTypes ? subServiceTypes.join("|") : subServiceType ?? null;
  const [orders, setOrders] = useState<Order[]>([]);
  const [businessTypes, setBusinessTypes] = useState<BusinessType[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [statusFilter, setStatusFilter] = useState("all");

  useEffect(() => {
    async function load() {
      try {
        const types = await fetchBusinessTypes();
        setBusinessTypes(types);
        const bt = types.find((t) => t.name === businessKey);
        if (bt) {
          const data = await fetchOrders({ business_type_id: bt.id });
          const allowed = subKey === null ? null : subKey.split("|");
          const filtered = allowed && (subServiceTypes || subServiceType) ? data.filter((o: Order) => allowed.includes(o.sub_service_type || "")) : data;
          setOrders(filtered);
        }
      } catch (err) {
        console.error("BLP load error:", err);
      } finally {
        setLoading(false);
      }
    }
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- subKey 已包含 subServiceType / subServiceTypes 的内容
  }, [businessKey, subKey]);

  const scopedOrders = useMemo(() => scope === "mine" ? orders.filter(order => isMyOrder(order, user?.name || "")) : orders, [orders, scope, user?.name]);
  const stats = useMemo(() => {
    const total = scopedOrders.length;
    const inProgress = scopedOrders.filter((o) => o.status === "进行中").length;
    const completed = scopedOrders.filter((o) => o.status === "已完成").length;
    const pending = scopedOrders.filter((o) => o.status === "待处理").length;
    // 按币种分别汇总，人民币和泰铢不能直接相加
    const cnyAmount = scopedOrders.filter((o) => o.can_view_money !== false && (o.currency || "CNY") === "CNY").reduce((sum, o) => sum + o.total_amount, 0);
    const thbAmount = scopedOrders.filter((o) => o.can_view_money !== false && o.currency === "THB").reduce((sum, o) => sum + o.total_amount, 0);
    return { total, inProgress, completed, pending, cnyAmount, thbAmount };
  }, [scopedOrders]);

  const filteredOrders = (search
    ? scopedOrders.filter((o) =>
        o.id.toLowerCase().includes(search.toLowerCase()) ||
        (o.display_no || "").toLowerCase().includes(search.toLowerCase()) ||
        o.customer_name.toLowerCase().includes(search.toLowerCase()) ||
        (o.trademark_name || "").toLowerCase().includes(search.toLowerCase())
      )
    : scopedOrders).filter((o) => statusFilter === "all" || o.status === statusFilter);

  const a = accentStyles(accentHue);
  // 「产品描述」（2026-11-10）：屏幕 ≥1280 单独一列；更窄时这一列收起，改在客户名下面小字显示。
  // 列宽按实测给：商标页多一列商标名称，给窄一点（页面内容最宽 1280，屏幕再宽表格也不变宽）。类名要写全（Tailwind 只认写死的类名）。
  const descWidth = businessKey === "商标" ? "max-w-[7rem] 2xl:max-w-[9rem]" : "max-w-[7rem] min-[1440px]:max-w-[12rem] 2xl:max-w-[16rem]";

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <div className="animate-pulse space-y-4">
          <div className="h-7 w-28 rounded bg-[var(--muted)]" />
          <div className="h-4 w-64 rounded bg-[var(--muted)]" />
          <div className="h-20 rounded-2xl bg-[var(--muted)]" />
          <div className="h-40 rounded-xl bg-[var(--muted)]" />
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-8 [contain:inline-size]">
      <div>
        <div className="flex items-center gap-2 mb-1">
          <Link href="/" className="shrink-0 rounded-md p-1 text-[var(--muted-foreground)] hover:bg-[var(--muted)] transition-colors" aria-label="返回仪表盘">
            <ArrowLeft className="size-4" />
          </Link>
          <h1 className="font-display text-2xl font-light tracking-tight text-[var(--foreground)]" style={{ textWrap: "balance" }}>{label}</h1>
        </div>
        <p className="mt-1.5 text-sm text-[var(--muted-foreground)] leading-relaxed">{description}</p>
      </div>

      {user?.role !== "client" && <div role="group" aria-label="订单范围" className="flex max-w-full flex-wrap gap-1 self-start rounded-lg border border-[var(--border)] bg-[var(--muted)] p-0.5">
        {([["mine", "我负责的"], ["all", "全部"]] as const).map(([key, text]) => <Button key={key} size="sm" variant="ghost" type="button" aria-pressed={scope === key} onClick={() => setScope(key)} className={cn(scope === key ? "bg-[var(--background)] text-[var(--foreground)] shadow-sm" : "text-[var(--muted-foreground)]")}>
          {text}
        </Button>)}
      </div>}

      <div className={cn("rounded-2xl border px-6 py-5 shadow-[0_2px_6px_rgba(0,0,0,0.04)]", a.accentBorder)}>
        <div className="flex flex-wrap items-end gap-6">
          <div className="min-w-[80px]">
            <span className="text-xs text-[var(--muted-foreground)]">总计</span>
            <p className="font-mono text-3xl font-semibold tabular-nums text-[var(--foreground)]">{stats.total}</p>
            <p className="text-xs text-[var(--muted-foreground)]">单</p>
          </div>
          <div className="flex flex-wrap gap-4 text-sm">
            <span><span className="text-[var(--info)]">▲</span> 进行中 <strong className="font-mono tabular-nums">{stats.inProgress}</strong></span>
            <span><span className="text-[var(--success)]">●</span> 已完成 <strong className="font-mono tabular-nums">{stats.completed}</strong></span>
            {stats.pending > 0 && <span><span className="text-[var(--warning)]">◉</span> 待处理 <strong className="font-mono tabular-nums">{stats.pending}</strong></span>}
          </div>
          <span className="ml-auto text-sm text-[var(--muted-foreground)]">总额 <strong className="font-mono tabular-nums text-[var(--foreground)]">
            {stats.cnyAmount > 0 || stats.thbAmount === 0 ? formatCurrency(stats.cnyAmount, "CNY") : null}
            {stats.cnyAmount > 0 && stats.thbAmount > 0 ? " + " : null}
            {stats.thbAmount > 0 ? formatCurrency(stats.thbAmount, "THB") : null}
          </strong></span>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium text-[var(--foreground)]">{stats.total > 0 ? `共 ${stats.total} 条订单` : "还没有订单"}</h2>
        </div>
        <div className="flex flex-wrap gap-2 w-full">
          <div className="flex min-w-0 gap-2 flex-1 sm:flex-none">
            <div className="relative min-w-0 flex-1 sm:w-56">
              <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[var(--muted-foreground)]" />
              <input
                ref={searchInputRef}
                placeholder="搜索订单号或客户名称..."
                onKeyDown={(e) => { if (e.key === "Enter") { setSearch(searchInputRef.current?.value || ""); } }}
                className="h-9 w-full rounded-md border border-[var(--border)] bg-[var(--background)] pl-8 pr-3 text-sm text-[var(--foreground)] outline-none placeholder:text-[var(--muted-foreground)] focus:border-[var(--ring)] focus:ring-2 focus:ring-[var(--ring)]/20"
              />
            </div>
            <button
              onClick={() => setSearch(searchInputRef.current?.value || "")}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--primary)] px-3 py-1 text-sm font-medium text-[var(--primary-foreground)] hover:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_15%)] transition-colors"
            >
              <Search className="size-3" />搜索
            </button>
          </div>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="h-9 rounded-md border border-[var(--border)] bg-[var(--background)] px-3 text-sm text-[var(--foreground)] outline-none focus:border-[var(--ring)] focus:ring-2 focus:ring-[var(--ring)]/20">
            <option value="all">全部状态</option>
            <option value="待处理">待处理</option>
            <option value="进行中">进行中</option>
            <option value="已完成">已完成</option>
            <option value="客户取消">客户取消</option>
          </select>
        </div>
        <div className="overflow-x-auto rounded-xl border border-[var(--border)] bg-[var(--background)]">
          <table className="w-full text-sm hidden md:table">
            <thead>
              <tr className="border-b border-[var(--border)]">
                <th className="py-3 px-4 text-left text-xs font-medium text-[var(--muted-foreground)] tracking-wide">订单号</th>
                {businessKey === "商标" && <th className="py-3 px-4 text-left text-xs font-medium text-[var(--muted-foreground)] tracking-wide max-md:hidden">商标名称</th>}
                <th className="py-3 px-4 text-left text-xs font-medium text-[var(--muted-foreground)] tracking-wide max-md:hidden">客户</th>
                {/* 产品描述（2026-11-10 老板要）：就是订单的「描述」，同一个客户多个产品时不用点进去看 */}
                <th className="py-3 px-4 text-left text-xs font-medium text-[var(--muted-foreground)] tracking-wide whitespace-nowrap hidden xl:table-cell">产品描述</th>
                <th className="py-3 px-4 text-left text-xs font-medium text-[var(--muted-foreground)] tracking-wide max-md:hidden">负责人</th>
                <th className="py-3 px-4 text-right text-xs font-medium text-[var(--muted-foreground)] tracking-wide">金额</th>
                <th className="py-3 px-4 text-left text-xs font-medium text-[var(--muted-foreground)] tracking-wide max-sm:hidden">日期</th>
                <th className="py-3 px-4 text-left text-xs font-medium text-[var(--muted-foreground)] tracking-wide">状态</th>
              </tr>
            </thead>
            <tbody>
              {filteredOrders.map((order) => (
                <tr key={order.id} className="border-b border-[var(--border)] transition-colors hover:bg-[var(--secondary)]">
                  <td className="py-3 px-4">
                    <Link href={`/orders/${order.id}`} className="font-mono text-xs font-medium text-[var(--accent-foreground)] hover:underline tabular-nums">{order.display_no || order.id}</Link>
                  </td>
                  {businessKey === "商标" && <td className="py-3 px-4 max-md:hidden text-[var(--foreground)]">{order.trademark_name || "—"}</td>}
                  <td className="py-3 px-4 max-md:hidden">
                    <div className="font-medium text-[var(--foreground)]">{order.customer_name}</div>
                    {/* 屏幕不够宽时「产品描述」那一列收起，改在客户名下面小字显示，免得挤得别的列竖着排 */}
                    {/* w-0 + min-w-full：只占客户名那么宽，不把这一列撑宽 */}
                    {productDescription(order) && <div className="xl:hidden mt-0.5 w-0 min-w-full truncate text-xs text-[var(--muted-foreground)]" title={productDescription(order)}>{productDescription(order)}</div>}
                  </td>
                  {/* 宽度跟着屏幕放：长的显示「…」、鼠标放上去看全文，不挤其他列 */}
                  <td className="py-3 px-4 hidden xl:table-cell text-[var(--foreground)]"><div className={cn("truncate", descWidth)} title={productDescription(order) || undefined}>{productDescription(order) || "—"}</div></td>
                  <td className="py-3 px-4 max-md:hidden text-[var(--foreground)]">{order.responsible_person}</td>
                  <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-[var(--foreground)]">{order.can_view_money === false ? "无权查看金额" : formatCurrency(order.total_amount, order.currency)}</td>
                  <td className="py-3 px-4 font-mono text-xs tabular-nums text-[var(--muted-foreground)] max-sm:hidden">{toThaiTime(order.created_at)}</td>
                  <td className="py-3 px-4"><span className={cn("inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium", orderStatusClass(order))}>{orderStatusLabel(order)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
          {/* 手机端卡片 */}
          <div className="md:hidden flex flex-col gap-2 p-3">
            {filteredOrders.map((order) => (
              <div key={order.id} className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
                <div className="flex items-center justify-between gap-2">
                  <Link href={`/orders/${order.id}`} className="font-mono text-xs font-medium text-[var(--accent-foreground)] hover:underline tabular-nums">{order.display_no || order.id}</Link>
                  <span className={cn("inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium", orderStatusClass(order))}>{orderStatusLabel(order)}</span>
                </div>
                <div className="mt-2 space-y-1.5 text-sm">
                  {businessKey === "商标" && <div className="flex justify-between gap-3"><span className="text-[var(--muted-foreground)]">商标名称</span><span>{order.trademark_name || "—"}</span></div>}
                  <div className="flex justify-between gap-3"><span className="text-[var(--muted-foreground)]">客户</span><span>{order.customer_name || "—"}</span></div>
                  {/* 手机上长描述折成最多两行（不能单行截断：会把卡片和整页撑宽） */}
                  <div className="flex justify-between gap-3"><span className="shrink-0 text-[var(--muted-foreground)]">产品描述</span><span className="min-w-0 text-right line-clamp-2 [overflow-wrap:anywhere]" title={productDescription(order) || undefined}>{productDescription(order) || "—"}</span></div>
                  <div className="flex justify-between gap-3"><span className="text-[var(--muted-foreground)]">负责人</span><span>{order.responsible_person || "—"}</span></div>
                  <div className="flex justify-between gap-3"><span className="text-[var(--muted-foreground)]">金额</span><span className="font-mono text-xs">{order.can_view_money === false ? "无权查看金额" : formatCurrency(order.total_amount, order.currency)}</span></div>
                  <div className="flex justify-between gap-3"><span className="text-[var(--muted-foreground)]">日期</span><span className="text-xs">{toThaiTime(order.created_at)}</span></div>
                </div>
              </div>
            ))}
          </div>
        </div>
        {filteredOrders.length === 0 && <div className="py-16 text-center"><p className="text-sm text-[var(--muted-foreground)]">{search ? "没有匹配的订单" : `还没有${label}订单，去看看吧`}</p></div>}
      </div>

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Link href={`/orders/new?biz=${businessKey}${subKey && !subKey.includes("|") ? `&sub=${encodeURIComponent(subKey)}` : subKey ? `&sub=${encodeURIComponent(subKey.split("|")[0])}` : ""}`} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--primary)] px-3 py-2 text-sm font-medium text-[var(--primary-foreground)] transition-all hover:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_15%)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"><Plus className="size-3.5" aria-hidden="true" />新建订单</Link>
        <Link href={`/documents?biz=${businessKey}`} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm font-medium text-[var(--foreground)] transition-all hover:bg-[var(--muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"><FileText className="size-3.5" aria-hidden="true" />去看文档</Link>
        <Link href={`/tasks?biz=${businessKey}`} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm font-medium text-[var(--foreground)] transition-all hover:bg-[var(--muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"><ClipboardList className="size-3.5" aria-hidden="true" />看看任务</Link>
      </div>
    </div>
  );
}
