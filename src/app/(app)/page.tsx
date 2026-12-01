"use client";

import { useState, useEffect, useMemo } from "react";
import { useAuth } from "@/components/auth-provider";
import Link from "next/link";
import dynamic from "next/dynamic";
import { cn } from "@/lib/utils";
import { StatCard } from "@/components/dashboard/stat-card";
import { TodoList } from "@/components/dashboard/todo-list";
import { LineBindBanner } from "@/components/line-settings";
import { fetchDashboardStats, fetchOrders, fetchAssignedSteps, fetchWithAuth, fetchBusinessTypes, orderStatusLabel, orderStatusClass } from "@/lib/api";
import type { Order, BusinessType } from "@/lib/api";

const BusinessChart = dynamic(
  () => import("@/components/dashboard/business-chart").then((mod) => mod.BusinessChart),
  { loading: () => <ChartSkeleton /> }
);

function ChartSkeleton() {
  return (
    <div className="rounded-2xl border-0 bg-[var(--card)] px-5 py-5 shadow-[0_2px_8px_rgba(0,0,0,0.06)]">
      <div className="mb-4 h-4 w-36 animate-pulse rounded bg-[var(--muted)]" />
      <div className="h-[280px] animate-pulse rounded-md bg-[var(--muted)]" />
    </div>
  );
}

export default function DashboardPage() {
  const { user } = useAuth();
  // 轨迹更新小板块：仅「可爱(keai)」和管理员可见
  const canSeeTracking = user?.role === "admin" || user?.name === "keai";
  const [stats, setStats] = useState({ total_orders: 0, in_progress: 0, completed: 0, canceled: 0, today_todos: 0 });
  const [orders, setOrders] = useState<Order[]>([]);
  const [businessTypes, setBusinessTypes] = useState<BusinessType[]>([]);
  const [orderSearch, setOrderSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [assignedSteps, setAssignedSteps] = useState<Array<{ step_id: number; order_id: string; step_name: string; status: string; business_type_name: string; customer_name?: string; via_owner?: number; can_start?: number }>>([]);
  const [stepsLoaded, setStepsLoaded] = useState(false);
  const [leaveDashboard, setLeaveDashboard] = useState<{ todayOnLeave: Array<{ employee_name: string; leave_type: string; start_date: string; end_date: string }>; upcomingLeave: Array<{ employee_name: string; leave_type: string; start_date: string; end_date: string }>; pendingCount: number; recent: any[] } | null>(null);
  const [attendanceAnomaly, setAttendanceAnomaly] = useState<{ late: Array<{ name: string; time: string }>; notClockedIn: string[] } | null>(null);
  const [logisticsStats, setLogisticsStats] = useState<{ total: number; pending: number; inProgress: number; completed: number; thisWeek: number; avgDelay: number; delayCount: number; overdueOrders: number[]; overdueCabinets: string[]; whCounts: Record<string, number> } | null>(null);

  useEffect(() => {
    async function load() {
      try {
        const [s, o, bt] = await Promise.all([
          fetchDashboardStats(),
          fetchOrders(),
          fetchBusinessTypes(),
        ]);
        setStats(s);
        setOrders(o);
        setBusinessTypes(bt);

        if (user?.name) {
          const steps = await fetchAssignedSteps(user.name);
          setAssignedSteps(steps);
          setStepsLoaded(true);
        }
      } catch (err) {
        console.error("Dashboard load error:", err);
      } finally {
        setLoading(false);
      }
    }
    load();
    // 管理员加载请假看板数据
    if (user?.role === "admin") {
      fetchWithAuth("/api/leave/dashboard", { cache: "no-store" })
        .then(r => r.json()).then(setLeaveDashboard).catch(() => {});
      fetchWithAuth("/api/attendance/anomaly", { cache: "no-store" })
        .then(r => r.json()).then(setAttendanceAnomaly).catch(() => {});
    }
    // 可爱 + 管理员加载轨迹更新统计（与物流板块共用同一接口，数字一致）
    if (canSeeTracking) {
      fetchWithAuth("/api/logistics?action=stats", { cache: "no-store" })
        .then(r => (r.ok ? r.json() : null))
        .then(setLogisticsStats)
        .catch(() => {});
    }
  }, []);

  const businessCounts = useMemo(() => {
    const map: Record<string, number> = {};
    orders.forEach((o) => {
      map[o.business_type_id] = (map[o.business_type_id] || 0) + 1;
    });
    return map;
  }, [orders]);

  // 订单搜索：按订单号模糊匹配（不区分大小写）；业务系统来的单也认业务系统单号（2026-10-22）
  const orderSearchResults = useMemo(() => {
    const q = orderSearch.trim().toLowerCase();
    if (!q) return [];
    return orders.filter((o) => o.id.toLowerCase().includes(q) || (o.display_no || "").toLowerCase().includes(q));
  }, [orders, orderSearch]);

  // 搜索结果按业务线分组
  const orderSearchGrouped = useMemo(() => {
    const map: Record<number, Order[]> = {};
    for (const o of orderSearchResults) {
      (map[o.business_type_id] ||= []).push(o);
    }
    return map;
  }, [orderSearchResults]);

  const bizName = (id: number) => businessTypes.find((b) => b.id === id)?.name || "其他";

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="font-display text-2xl font-light tracking-tight text-[var(--foreground)]" style={{ textWrap: "balance" }}>
          仪表盘
        </h1>
        <p className="mt-1 text-sm text-[var(--muted-foreground)]">
          {loading ? "正在加载..." : `早上好，${user?.name || "用户"}。今天有 ${stats.today_todos} 件事等着你。`}
        </p>
      </div>

      {/* 开通了 LINE 提醒但自己还没绑定时，提示去绑定（客户账号不显示） */}
      <LineBindBanner />

      {/* 订单搜索 */}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-5 py-4">
        <input
          type="text"
          value={orderSearch}
          onChange={(e) => setOrderSearch(e.target.value)}
          placeholder="搜索订单号（输入部分即可，如 ORD）..."
          className="h-9 w-full max-w-md rounded-md border border-[var(--border)] bg-[var(--background)] px-3 text-sm text-[var(--foreground)] outline-none focus:border-[var(--ring)]"
        />
        {orderSearch.trim() !== "" && (
          <div className="mt-3">
            {orderSearchResults.length === 0 ? (
              <p className="py-4 text-center text-sm text-[var(--muted-foreground)]">没有找到相关订单</p>
            ) : (
              <div className="space-y-3">
                {Object.entries(orderSearchGrouped).map(([bizId, list]) => (
                  <div key={bizId}>
                    <p className="mb-1 text-xs font-medium text-[var(--muted-foreground)]">{bizName(Number(bizId))}</p>
                    <div className="space-y-1">
                      {list.map((o) => (
                        <Link
                          key={o.id}
                          href={`/orders/${o.id}`}
                          className="flex items-center gap-3 rounded-md border border-[var(--border)] px-3 py-2 transition-colors hover:bg-[var(--muted)]/30"
                        >
                          <span className="font-mono text-sm font-medium text-[var(--primary)]">{o.display_no || o.id}</span>
                          <span className="min-w-0 flex-1 truncate text-sm text-[var(--foreground)]">{o.customer_name}</span>
                          <span className={cn("inline-flex shrink-0 rounded-full px-2 py-0.5 text-xs font-medium", orderStatusClass(o))}>{orderStatusLabel(o)}</span>
                        </Link>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        <StatCard label="总订单" value={stats.total_orders} href="/orders" />
        <StatCard label="进行中" value={stats.in_progress} href="/orders?status=进行中" />
        <StatCard label="已完成" value={stats.completed} href="/orders?status=已完成" />
        <StatCard label="已取消" value={stats.canceled} href="/orders?status=客户取消" />
        <StatCard label="今日待办" value={stats.today_todos} href="/tasks" />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {leaveDashboard && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-5 py-5">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-medium text-[var(--foreground)]">请假</h2>
              <Link href="/internal" className="text-xs text-[var(--primary)] hover:underline">查看全部</Link>
            </div>

            {/* 今日请假 */}
            <p className="mb-2 text-xs font-medium text-[var(--muted-foreground)]">今日请假</p>
            {leaveDashboard.todayOnLeave.length > 0 ? (
              <div className="flex flex-wrap gap-2 mb-3">
                {leaveDashboard.todayOnLeave.map((l, i) => (
                  <span key={i} className="inline-flex items-center gap-1 rounded-full bg-blue-100 dark:bg-blue-950/30 px-3 py-1 text-xs font-medium text-blue-700 dark:text-blue-300">
                    {l.employee_name} · {l.leave_type}
                  </span>
                ))}
              </div>
            ) : (
              <p className="mb-3 text-xs text-[var(--muted-foreground)]">今天无人请假</p>
            )}

            {/* 未来十四天请假 */}
            <p className="mb-2 text-xs font-medium text-[var(--muted-foreground)]">未来十四天请假</p>
            {leaveDashboard.upcomingLeave.length > 0 ? (
              <div className="space-y-1.5">
                {leaveDashboard.upcomingLeave.map((l, i) => (
                  <div key={i} className="flex items-center justify-between gap-3 text-sm">
                    <span className="min-w-0 text-[var(--foreground)]">{l.employee_name} · {l.leave_type}</span>
                    <span className="shrink-0 text-xs text-[var(--muted-foreground)]">{l.start_date} ~ {l.end_date}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-[var(--muted-foreground)]">未来十四天无人请假</p>
            )}

            {/* 待审批 */}
            {leaveDashboard.pendingCount > 0 && (
              <div className="mt-3 flex items-center gap-2 text-xs">
                <span className="inline-flex size-2 rounded-full bg-amber-500" />
                <span className="text-[var(--muted-foreground)]">待审批</span>
                <Link href="/internal" className="font-semibold text-amber-600 hover:underline">{leaveDashboard.pendingCount} 条</Link>
              </div>
            )}
          </div>
        )}

        {attendanceAnomaly && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-5 py-5">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-base font-medium text-[var(--foreground)]">考勤异常</h2>
              <Link href="/internal" className="text-xs text-[var(--primary)] hover:underline">查看全部</Link>
            </div>

            {/* 今天迟到 */}
            <p className="mb-2 text-xs font-medium text-[var(--muted-foreground)]">今天迟到</p>
            {attendanceAnomaly.late.length > 0 ? (
              <div className="flex flex-wrap gap-2 mb-3">
                {attendanceAnomaly.late.map((l, i) => (
                  <span key={i} className="inline-flex items-center gap-1 rounded-full bg-amber-100 dark:bg-amber-950/30 px-3 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                    {l.name} · {l.time}
                  </span>
                ))}
              </div>
            ) : (
              <p className="mb-3 text-xs text-[var(--muted-foreground)]">今天没人迟到</p>
            )}

            {/* 还没打卡 */}
            <p className="mb-2 text-xs font-medium text-[var(--muted-foreground)]">还没打卡</p>
            {attendanceAnomaly.notClockedIn.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {attendanceAnomaly.notClockedIn.map((name, i) => (
                  <span key={i} className="inline-flex items-center gap-1 rounded-full bg-red-100 dark:bg-red-950/30 px-3 py-1 text-xs font-medium text-red-700 dark:text-red-300">
                    {name}
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-xs text-[var(--muted-foreground)]">全员已到岗</p>
            )}
          </div>
        )}
      </div>

      {canSeeTracking && logisticsStats && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-5 py-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-medium text-[var(--foreground)]">轨迹更新</h2>
            <Link href="/logistics?filter=all" className="text-xs text-[var(--primary)] hover:underline">查看全部</Link>
          </div>

          {/* 四个状态卡片 */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Link href="/logistics?filter=all" className="block rounded-lg bg-[var(--secondary)]/50 px-3 py-3 transition-colors hover:bg-[var(--secondary)]">
              <p className="text-2xl font-bold text-[var(--foreground)]">{logisticsStats.total}</p>
              <p className="text-xs text-[var(--muted-foreground)]">全部柜号</p>
            </Link>
            <div className="rounded-lg bg-[var(--secondary)]/50 px-3 py-3">
              <p className="text-2xl font-bold text-[var(--foreground)]">{logisticsStats.pending}</p>
              <p className="text-xs text-[var(--muted-foreground)]">待处理</p>
            </div>
            <Link href="/logistics?filter=in_progress" className="block rounded-lg bg-[var(--secondary)]/50 px-3 py-3 transition-colors hover:bg-[var(--secondary)]">
              <p className="text-2xl font-bold text-[var(--foreground)]">{logisticsStats.inProgress}</p>
              <p className="text-xs text-[var(--muted-foreground)]">进行中</p>
            </Link>
            <div className="rounded-lg bg-[var(--secondary)]/50 px-3 py-3">
              <p className="text-2xl font-bold text-[var(--foreground)]">{logisticsStats.completed}</p>
              <p className="text-xs text-[var(--muted-foreground)]">已完成</p>
            </div>
          </div>

          {/* 进度占比条 */}
          <div className="mt-3">
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--muted)]">
              <div className="bg-amber-500" style={{ width: `${logisticsStats.total ? Math.round((logisticsStats.pending / logisticsStats.total) * 100) : 0}%` }} />
              <div className="bg-blue-500" style={{ width: `${logisticsStats.total ? Math.round((logisticsStats.inProgress / logisticsStats.total) * 100) : 0}%` }} />
              <div className="bg-emerald-500" style={{ width: `${logisticsStats.total ? Math.round((logisticsStats.completed / logisticsStats.total) * 100) : 0}%` }} />
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--muted-foreground)]">
              <span className="inline-flex items-center gap-1.5"><span className="inline-block size-2 rounded-full bg-amber-500" />待处理 {logisticsStats.pending}</span>
              <span className="inline-flex items-center gap-1.5"><span className="inline-block size-2 rounded-full bg-blue-500" />进行中 {logisticsStats.inProgress}</span>
              <span className="inline-flex items-center gap-1.5"><span className="inline-block size-2 rounded-full bg-emerald-500" />已完成 {logisticsStats.completed}</span>
            </div>
          </div>

          {/* 仓库分布 */}
          <div className="mt-4">
            <p className="mb-2 text-xs font-medium text-[var(--muted-foreground)]">仓库分布</p>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {["义乌", "深圳", "广州", "东莞", "揭阳"].map((w) => {
                const count = logisticsStats.whCounts?.[w] || 0;
                const maxWh = Math.max(1, ...["义乌", "深圳", "广州", "东莞", "揭阳"].map((x) => logisticsStats.whCounts?.[x] || 0));
                return (
                  <div key={w} className="flex flex-col gap-1">
                    <span className="text-xs text-[var(--muted-foreground)]">{w}</span>
                    <span className="text-sm font-bold text-[var(--foreground)]">{count}</span>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--muted)]">
                      <div className="h-full rounded-full bg-[var(--primary)]" style={{ width: `${Math.round((count / maxWh) * 100)}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 拆派仓延迟 */}
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-3 dark:border-red-800 dark:bg-red-950/30">
            <div className="flex items-baseline justify-between">
              <p className="text-xs font-medium text-[var(--muted-foreground)]">拆派仓平均延迟</p>
              <p className="text-2xl font-bold text-red-600 dark:text-red-400">
                {logisticsStats.delayCount > 0 ? `${logisticsStats.avgDelay.toFixed(1)}天` : "—"}
              </p>
            </div>
            {logisticsStats.overdueCabinets && logisticsStats.overdueCabinets.length > 0 ? (
              <div className="mt-2">
                <p className="text-xs text-red-700 dark:text-red-400">延迟超标柜号（{logisticsStats.overdueCabinets.length}）：</p>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {logisticsStats.overdueCabinets.map((c, i) => (
                    <span key={i} className="rounded bg-red-100 px-2 py-0.5 font-mono text-xs text-red-700 dark:bg-red-900/40 dark:text-red-300">{c}</span>
                  ))}
                </div>
              </div>
            ) : (
              <p className="mt-1 text-xs text-[var(--muted-foreground)]">暂无延迟超标柜号</p>
            )}
          </div>
        </div>
      )}

      {stepsLoaded && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-5 py-5">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-base font-medium text-[var(--foreground)]">我的环节</h2>
            <span className="text-xs text-[var(--muted-foreground)]">共 {assignedSteps.length} 个</span>
          </div>
          {assignedSteps.length > 0 ? (
            <div className="divide-y divide-[var(--border)]">
              {assignedSteps.map((step) => (
                <div key={step.step_id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                  <Link href={`/orders/${step.order_id}`} className="shrink-0 font-mono text-xs font-medium text-[var(--primary)] hover:underline">
                    {step.order_id}
                  </Link>
                  <span className="min-w-0 flex-1 truncate text-sm text-[var(--foreground)]">{step.step_name}{step.customer_name ? <span className="text-xs text-[var(--muted-foreground)]"> · {step.customer_name}</span> : null}</span>
                  {step.status === "待处理" && !step.can_start && <span className="shrink-0 rounded-md bg-[var(--muted)] px-1.5 py-0.5 text-xs text-[var(--muted-foreground)]">等前一步</span>}
                  {!!step.via_owner && <span className="shrink-0 rounded-md bg-[var(--muted)] px-1.5 py-0.5 text-xs text-[var(--muted-foreground)]" title="这一步没写经办人，算这张单负责人的">我是负责人</span>}
                  <span className="shrink-0 rounded-md bg-[var(--secondary)] px-1.5 py-0.5 text-xs text-[var(--secondary-foreground)]">{step.business_type_name}</span>
                  <span className={cn(
                    "shrink-0 inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium",
                    step.status === "进行中" ? "bg-[color-mix(in_oklch,var(--info),var(--background)_85%)] text-[var(--info)]" :
                    step.status === "阻塞" ? "bg-[color-mix(in_oklch,var(--destructive),var(--background)_92%)] text-[var(--destructive)]" :
                    step.status === "已完成" ? "bg-[color-mix(in_oklch,var(--success),var(--background)_85%)] text-[oklch(0.38_0.14_155)]" :
                    "bg-[color-mix(in_oklch,var(--warning),var(--background)_85%)] text-[oklch(0.40_0.14_85)]"
                  )}>{step.status}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="py-6 text-center text-sm text-[var(--muted-foreground)]">暂无分配的环节</p>
          )}
        </div>
      )}


      <BusinessChart data={businessCounts} />

      {/* 这里列的是全公司没办完的单，不是本人的待办（本人的看上面「我的环节」）；客户取消的单不列（2026-10-15） */}
      <TodoList title="全公司未完成订单" orders={orders.filter((o) => o.status !== "已完成" && o.status !== "客户取消")} />
    </div>
  );
}
