// 老板 2026 年 12 月 2 日定：旧沙箱白名单加载实际第11/12轮共用判断及本轮组合。
exports.orderEntryDependencies = (load, overrides = {}) => {
  const next = { NextResponse: { json: (body, init) => Response.json(body, init) } };
  const access = load('src/lib/order-access.ts', {
    'next/server': next,
    './client-scope': { isClientOrderVisible() { throw Error('Client scope is outside this staff-only fixture'); } },
    './order-list-filters': load('src/lib/order-list-filters.ts'),
  });
  const entry = load('src/lib/order-entry-access.ts', { 'next/server': next, './order-access': { ...access, ...overrides } });
  return { '@/lib/order-access': access, '@/lib/order-entry-access': entry };
};
