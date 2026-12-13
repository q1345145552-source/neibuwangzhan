/**
 * 左边菜单重新分组（2026-11-03）：只挪位置，名字、地址、谁能看到都不能变。
 * 下面 OLD_* 是改之前 sidebar.tsx 里的清单和过滤规则，拿它逐个角色对照。
 * 只有「代理记账」是同一批新加的，所以写在 OLD_INTERNAL 和 OLD_ADMIN_ONLY 里：菜单和代理记账功能要一起上线。
 * Run: ~/.local/node24/bin/node scripts/test-sidebar-nav.mts
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { BOTTOM_NAV, NAV_GROUPS, TOP_NAV, groupKeyOf, groupsForRole, navForRole } = createRequire(import.meta.url)('../src/components/sidebar-nav.ts') as typeof import('../src/components/sidebar-nav');

const OLD_NAVIGATION: [string, string][] = [['老板今日', '/boss-today'], ['全局搜索', '/search'], ['公司档案', '/company-archives'], ['我的文件夹', '/my-folder'], ['仪表盘', '/'], ['数据总览', '/visualization'], ['监督看板', '/boss-supervision'], ['我的待办', '/todos'], ['工单', '/issues'], ['我的项目', '/projects'], ['员工动态', '/activity'], ['消息', '/messages'], ['消息中心', '/notifications'], ['老板通知', '/announcements'], ['通知/规则', '/notice-rules'], ['规则库', '/rules'], ['工作记录', '/work-reports'], ['会议记录', '/meetings'], ['资产台账', '/assets'], ['想法记录', '/ideas']];
const OLD_BUSINESS: [string, string][] = [['订单管理', '/orders'], ['待分类（待领取）', '/orders/unclassified'], ['公司注册', '/company-registration'], ['工作签证', '/work-visa'], ['社保开户', '/social-security'], ['商标', '/trademark'], ['FDA认证', '/fda-certification'], ['TISI', '/tisi'], ['DLD', '/dld'], ['清关', '/customs-clearance'], ['地址认证', '/address-certification'], ['Mall开店', '/mall-store'], ['店铺管理', '/internal/shopee'], ['NBTC', '/nbtc']];
const OLD_CUSTOMER: [string, string][] = [['客户管理', '/customers'], ['问题跟踪', '/problems'], ['客户评价', '/customer-ratings']];
const OLD_VAT: [string, string][] = [['VAT申报', '/vat'], ['预扣税申报', '/wht']];
const OLD_AGENCY: [string, string][] = [['机构管理', '/agency'], ['达人发现', '/agency/influencers'], ['签约跟进', '/agency/contracts'], ['品牌孵化', '/agency/incubation']];
const OLD_LOGISTICS: [string, string][] = [['轨迹更新', '/logistics'], ['话术模板', '/logistics/scripts']];
const OLD_INTERNAL: [string, string][] = [['内部管理', '/internal'], ['员工档案', '/internal/employees'], ['请假', '/internal/leave'], ['奖惩制度', '/internal/rewards'], ['周报', '/internal/weekly-report'], ['模板库', '/internal/templates'], ['办理月报', '/internal/handling-report'], ['代理记账', '/agent-rebates']];
const OLD_UTILITY: [string, string][] = [['任务看板', '/tasks'], ['文档管理', '/documents'], ['费用管理', '/finance'], ['流程设置', '/workflows'], ['设置', '/settings']];
const OLD_ADMIN_ONLY = new Set(['办理月报', '流程设置', '代理记账']);

function oldVisible(role: string | undefined, agencyEnabled: boolean): string[] {
  const nav = role === 'admin' ? OLD_NAVIGATION : OLD_NAVIGATION.filter(([n]) => !(role === 'client' && ['全局搜索', '我的文件夹', '公司档案'].includes(n)) && n !== '老板今日' && n !== '数据总览' && n !== '监督看板' && n !== '员工动态' && n !== '我的项目' && !(role === 'client' && n === '通知/规则'));
  const customer = role === 'client' ? OLD_CUSTOMER.filter(([n]) => n !== '客户评价') : OLD_CUSTOMER;
  const forRole = (items: [string, string][]) => role === 'admin' ? items : items.filter(([n]) => !OLD_ADMIN_ONLY.has(n));
  return [...nav, ...OLD_VAT, ...customer, ...OLD_BUSINESS, ...(agencyEnabled ? OLD_AGENCY : []), ...OLD_LOGISTICS, ...forRole(OLD_INTERNAL), ...forRole(OLD_UTILITY)].map(([n, h]) => `${n} ${h}`).sort();
}
function newVisible(role: string | undefined, agencyEnabled: boolean): string[] {
  return [...navForRole(TOP_NAV, role), ...groupsForRole(role, agencyEnabled).flatMap(g => g.items), ...navForRole(BOTTOM_NAV, role)].map(i => `${i.name} ${i.href}`).sort();
}

for (const role of ['admin', 'employee', 'client', undefined]) for (const agency of [true, false]) {
  const expected = [...oldVisible(role, agency), ...(role === 'admin' ? ['固定任务 /recurring-tasks', '返佣设置 /internal/commission-settings', '返佣 /internal/commissions'] : []), ...(role !== 'client' ? ['ค่าคอมมิชชั่นของฉัน / 我的返佣 /internal/my-commissions', 'งานวันนี้ของฉัน / 我的今日 /my-today'] : [])].sort();
  assert.deepEqual(newVisible(role, agency), expected, `${role} agency=${agency}`);
}
assert.equal(newVisible('admin', true).length, 63, '本轮增加管理员固定任务');
assert.equal(new Set(newVisible('admin', true)).size, 63, '没有重复');

// 当前工作区已经恢复原分组；按开工前的位置断言，只在内部管理末尾增加一项。
assert.deepEqual(NAV_GROUPS.map(g => [g.key, g.label, g.items.map(i => i.name)]), [
  ['tax', '税务', ['VAT申报', '预扣税申报', '代理记账']],
  ['customers', '客户', ['客户管理', '问题跟踪', '客户评价']],
  ['business', '业务线', OLD_BUSINESS.map(([name]) => name)],
  ['agency', '机构', OLD_AGENCY.map(([name]) => name)],
  ['logistics', '物流', OLD_LOGISTICS.map(([name]) => name)],
  ['internal', '内部管理', [...OLD_INTERNAL.filter(([name]) => name !== '代理记账').map(([name]) => name), '返佣', '返佣设置', 'ค่าคอมมิชชั่นของฉัน / 我的返佣']],
  ['tools', '工具', OLD_UTILITY.map(([name]) => name)],
]);
const todayIndex = OLD_NAVIGATION.findIndex(([name]) => name === '我的待办');
assert.deepEqual(TOP_NAV.map(i => [i.name, i.href]), [...OLD_NAVIGATION.slice(0, todayIndex), ['งานวันนี้ของฉัน / 我的今日', '/my-today'], OLD_NAVIGATION[todayIndex], ['固定任务', '/recurring-tasks'], ...OLD_NAVIGATION.slice(todayIndex + 1)]);
assert(!newVisible('client', true).some(i => i.includes('/my-today')));
for (const role of ['admin', 'employee']) assert(newVisible(role, true).some(i => i.includes('/my-today')));
assert.equal(NAV_GROUPS.filter(g => g.defaultOpen).length, 0, '原有分组默认收起');
for (const role of ['employee', 'client', undefined]) assert(!newVisible(role, true).some(i => i.startsWith('返佣设置 ') || i.startsWith('返佣 ')));

for (const [path, key] of [['/orders', 'business'], ['/orders/ORD1', 'business'], ['/orders/unclassified', 'business'], ['/agent-rebates', 'tax'], ['/internal/handling-report', 'internal'], ['/internal/commission-settings', 'internal'], ['/company-registration', 'business'], ['/internal', 'internal'], ['/internal/leave', 'internal'], ['/internal/weekly-report', 'internal'], ['/internal/payslips', 'internal'], ['/agency/factories', 'agency'], ['/agency/factories/3', 'agency'], ['/vat/3', 'tax'], ['/agency/contracts', 'agency'], ['/logistics/scripts', 'logistics'], ['/', null], ['/settings', 'tools']] as const) {
  assert.equal(groupKeyOf(path), key, path);
}
console.log('ALL PASS');
assert(!newVisible('client', true).some(i => i.includes('/internal/my-commissions')));
for (const role of ['admin', 'employee']) assert(newVisible(role, true).some(i => i.includes('/internal/my-commissions')));

for (const role of ['employee', 'client', undefined]) assert(!newVisible(role, true).some(i => i.includes('/recurring-tasks')));
