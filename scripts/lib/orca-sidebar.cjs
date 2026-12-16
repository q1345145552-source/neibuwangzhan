/* 界面测试共用：手机宽度下等左侧菜单收起，不依赖动画帧。
 * Orca 的测试标签在后台时不跑 requestAnimationFrame，侧栏 200ms 收起过渡会停在半路，
 * 用 rAF 轮询 #sidebar-nav 位置的测试就会一直等。这里只在测试打开的页面里关掉侧栏过渡
 * （做法同 scripts/test-boss-today-30-ui.cjs），菜单直接到最终位置，再用 Orca 的 wait --fn
 * 检查它确实已经收起（不改被测页面的排版，也不改功能代码）。
 * 换页（location.href / reload）后注入的样式会消失，每次改视口后都要重新调用。
 */
const STYLE_ID = 'xt-test-no-sidebar-anim';

const disableSidebarAnimation = evaluate => evaluate(`(()=>{if(!document.getElementById('${STYLE_ID}')){const s=document.createElement('style');s.id='${STYLE_ID}';s.textContent='#sidebar-nav{transition:none!important}';document.head.append(s);}return true})()`);

// width < 768 时等菜单右边缘 <= maxRight（已移出屏幕）；>= 768 时只确认视口宽度生效。
function waitSidebarSettled(browser, evaluate, width, maxRight = 1) {
  disableSidebarAnimation(evaluate);
  browser('wait', ['--fn', `innerWidth===${width}&&(innerWidth>=768||document.querySelector('#sidebar-nav').getBoundingClientRect().right<=${maxRight})`]);
}

module.exports = { disableSidebarAnimation, waitSidebarSettled };
