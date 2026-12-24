/*
 * MosDNS 数据统计页面（LuCI View）
 *
 * 页面功能：
 *   1. 总览卡片：DNS 查询总量 / 拦截数 / 缓存数 / 平均延迟，各带迷你趋势图（sparkline）
 *   2. 缓存统计：按 cache 插件 tag 展示请求数、普通/过期命中、命中率与缓存条目数
 *   3. 排行榜：热门查询域名、热门拦截域名、热门客户端
 *   4. 实时查询日志：搜索、过滤（all/blocked/cached）、分页、点击查看详情
 *   5. 从日志详情弹窗直接把域名加入白名单或黑名单
 *
 * 数据来源：luci.mosdns RPC（get_stats / get_history / get_top / get_logs /
 *          clear_query_logs）；租约映射由 get_top 附带返回，缓存统计由 get_stats 附带返回
 * 刷新机制：poll.add(pollScheduler) 定时轮询；仅当处于第 1 页且无搜索词时
 *          才自动刷新日志，避免干扰用户正在浏览的分页/搜索结果。
 */
'use strict';
'require dom';
'require fs';
'require poll';
'require rpc';
'require ui';
'require view';

/* ===== RPC 接口声明：对应 rpcd 插件 luci.mosdns 的方法 ===== */

// 获取统计汇总（总量 / 拦截 / 缓存 / 平均延迟 / QPS）
const callGetStats = rpc.declare({
	object: 'luci.mosdns',
	method: 'get_stats',
	expect: { '': {} }
});

// 获取历史趋势点（用于 sparkline，points 参数指定点数）
const callGetHistory = rpc.declare({
	object: 'luci.mosdns',
	method: 'get_history',
	params: ['points'],
	expect: { '': {} }
});

// 获取排行榜数据（热门域名 / 拦截域名 / 客户端，limit 参数限制条数）
const callGetTop = rpc.declare({
	object: 'luci.mosdns',
	method: 'get_top',
	params: ['limit'],
	expect: { '': {} }
});

// 分页查询实时日志：limit 每页条数、offset 偏移、search 关键字、filter 过滤条件
const callGetLogs = rpc.declare({
	object: 'luci.mosdns',
	method: 'get_logs',
	params: ['limit', 'offset', 'search', 'filter'],
	expect: { '': {} }
});

// 清空实时查询日志与排行榜
const callClearQueryLogs = rpc.declare({
	object: 'luci.mosdns',
	method: 'clear_query_logs',
	expect: { '': {} }
});

// 清空全部数据统计（累计计数 / 排行榜 / 历史 / 查询日志）
const callClearStats = rpc.declare({
	object: 'luci.mosdns',
	method: 'clear_stats',
	expect: { '': {} }
});

// 刷新缓存：传入 tag 只刷新指定缓存，不传则刷新全部缓存
const callFlushCache = rpc.declare({
	object: 'luci.mosdns',
	method: 'flush_cache',
	params: ['tag'],
	expect: { '': {} }
});

/* ===== 模块级状态：搜索/过滤/分页条件，以及 DOM 节点和缓存 ===== */
let filterVal = 'all';
let searchVal = '';
let pageIdx = 0;
const PAGE_SIZE = 20;
const WHITELIST_FILE = '/etc/mosdns/rule/whitelist.txt';
const BLOCKLIST_FILE = '/etc/mosdns/rule/blocklist.txt';

// 日志请求序号：定时轮询与筛选/搜索/翻页会并发拉取日志，慢请求晚返回时
// 必须丢弃，否则会把旧筛选条件的结果盖到新结果上（表现为筛选状态来回跳）。
let logsReqSeq = 0;

let nodeStats;                  // 总览卡片容器
let nodeCache;                  // 缓存统计表格容器
let nodeUpstream;               // 上游统计表格容器
let nodeTop;                    // 排行榜容器
let nodeLogs;                   // 日志表格容器
let autoStatusBadge;            // 页内「Live / Paused」状态徽章容器
let statsElements = null;       // 总览卡片 DOM 引用集合，避免每次轮询重建
let currentBadgeState = null;   // 徽章当前状态字符串，避免无变化时重复渲染
let lastCacheJson = '';         // 上次缓存统计数据的 JSON，用于跳过无变化重绘
let lastUpstreamJson = '';      // 上次上游统计数据的 JSON，用于跳过无变化重绘
let lastTopJson = '';           // 上次排行榜数据的 JSON，用于跳过无变化重绘
let lastLogsJson = '';          // 上次日志数据的 JSON，用于跳过无变化重绘
let lastLogsTotal = null;       // 上次成功拉取日志时的 total_queries 基准；无新查询时跳过日志 RPC
let clientLeases = {};          // IP → 主机名映射

/* ===== 工具函数 ===== */

// 去掉 ::ffff: 前缀（IPv4-mapped IPv6），空值统一显示为 '-'
const cleanIP = ip => {
	if (!ip) return '-';
	return ip.replace(/^::ffff:/i, '');
};

// 把客户端 IP 显示成「主机名 (IP)」：优先从租约表查主机名，查不到则只显示 IP
const getClientDisplay = ip => {
	const cleaned = cleanIP(ip);
	if (!cleaned || cleaned === '-') return { display: '-', title: '-', host: null, ip: '-' };

	const host = clientLeases[cleaned] || clientLeases[cleaned.toLowerCase()] || clientLeases[ip] || clientLeases[ip?.toLowerCase?.()];
	if (host && host !== '*' && host !== 'unknown' && host !== '') {
		return {
			display: `${host} (${cleaned})`,
			title: `${host} (${cleaned})`,
			host: host,
			ip: cleaned
		};
	}

	return {
		display: cleaned,
		title: cleaned,
		host: null,
		ip: cleaned
	};
};

// 向 <head> 注入本页专用 CSS（卡片、徽章、排行榜、分页、详情弹窗、移动端适配、暗色模式）
// 通过固定 id 保证只注入一次
const injectStyles = () => {
	if (document.getElementById('mosdns-statistics-styles'))
		return;

	/* HTML Styles provided by DeepSeek Chat */
	const css = [
		'.mosdns-statistics-page .cbi-input-text, .mosdns-statistics-page .cbi-input-select, .mosdns-statistics-modal-input { background: var(--cb-field, #fff) !important; color: var(--cb-text, #1a1f36) !important; border: 1px solid var(--cb-border-strong, rgba(125,125,125,.3)) !important; color-scheme: inherit; }',
		'.mosdns-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem; margin-bottom: 1.25rem; }',
		'.mosdns-rankings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }',
		'.mosdns-stat-card { background: var(--cb-card, #fff); color: var(--cb-text, inherit); border: 1px solid var(--cb-card-edge, rgba(0,0,0,0.08)); border-radius: var(--cb-radius-md, 8px); padding: 1rem 1.2rem; box-shadow: var(--cb-shadow, 0 2px 6px rgba(0,0,0,0.03)); display: flex; flex-direction: column; justify-content: space-between; position: relative; overflow: hidden; }',
		'.mosdns-stat-card .title-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; font-size: 0.85rem; opacity: 0.75; font-weight: 500; }',
		'.mosdns-stat-card .metric-val { font-size: 1.85rem; font-weight: 700; line-height: 1.1; letter-spacing: -0.02em; }',
		'.mosdns-stat-card .subtext { font-size: 0.8rem; opacity: 0.6; margin-top: 0.4rem; }',
		'.mosdns-sparkline-wrap { margin-top: 0.5rem; height: 44px; position: relative; overflow: visible; display: flex; align-items: flex-end; touch-action: none; -webkit-user-select: none; user-select: none; }',
		'.mosdns-sparkline { width: 100%; height: 100%; display: block; overflow: visible; }',
		'.mosdns-sparkline-tooltip { position: absolute; pointer-events: none; z-index: 20; padding: 0.25rem 0.5rem; border-radius: 5px; background: var(--cb-popover, var(--cb-card, #fff)); color: var(--cb-text, inherit); border: 1px solid var(--cb-border, rgba(0,0,0,0.12)); box-shadow: var(--cb-shadow-pop, 0 3px 10px rgba(0,0,0,0.12)); line-height: 1.25; text-align: center; white-space: nowrap; transition: opacity 0.15s ease; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }',
		'.spark-hover-hitbox { touch-action: none; -webkit-user-select: none; user-select: none; cursor: crosshair; }',
		'.mosdns-rank-panel { background: var(--cb-card, #fff); color: var(--cb-text, inherit); border: 1px solid var(--cb-card-edge, rgba(0,0,0,0.08)); border-radius: var(--cb-radius-md, 8px); padding: 1rem 1.1rem; box-shadow: var(--cb-shadow, 0 2px 6px rgba(0,0,0,0.03)); }',
		'.mosdns-rank-panel h4 { margin: 0 0 0.85rem 0; font-size: 0.95rem; font-weight: 600; display: flex; align-items: center; justify-content: space-between; }',
		'.mosdns-rank-item { position: relative; overflow: hidden; border-radius: 6px; padding: 0.35rem 0.65rem; display: flex; justify-content: space-between; align-items: center; background: var(--cb-card-2, rgba(125,125,125,0.03)); border: 1px solid var(--cb-card-edge, rgba(125,125,125,0.08)); margin-bottom: 0.35rem; }',
		'.mosdns-rank-bar { position: absolute; left: 0; top: 0; bottom: 0; opacity: 0.15; pointer-events: none; transition: width .3s ease; }',
		'.mosdns-cache-panel { margin-bottom: 1.25rem; }',
		'.mosdns-cache-title { margin: 0 0 0.75rem 0; font-size: 0.95rem; font-weight: 600; }',
		'.mosdns-cache-scroll { overflow-x: auto; }',
		'.mosdns-cache-table { width: 100%; border-collapse: collapse; }',
		'.mosdns-cache-table th, .mosdns-cache-table td { padding: 0.55rem 0.65rem; border-bottom: 1px solid var(--cb-sep, rgba(125,125,125,0.12)); text-align: center; white-space: nowrap; font-family: inherit; }',
		'.mosdns-cache-table th:first-child, .mosdns-cache-table td:first-child { padding-left: 0; }',
		'.mosdns-cache-table th { font-size: 0.78rem; opacity: 0.7; font-weight: 600; }',
		'.mosdns-cache-table td { font-size: 0.85rem; font-weight: 600; }',
		'.mosdns-cache-table .cache-total-row { background: rgba(59,130,246,0.06); font-weight: 600; }',
		'.mosdns-cache-table tbody tr:last-child td { border-bottom: none; }',
		'.mosdns-cache-flush { font-size: 0.78rem; padding: 0.2em 0.7em; line-height: 1.4; background: #28a745 !important; color: #fff !important; border: 1px solid #28a745 !important; }',
		'.mosdns-cache-flush:hover { background: #28a745 !important; color: #fff !important; border-color: #28a745 !important; }',
		'.mosdns-confirm-flush { background: #28a745 !important; color: #fff !important; border: 1px solid #28a745 !important; }',
		'.mosdns-confirm-flush:hover { background: #28a745 !important; color: #fff !important; border-color: #28a745 !important; }',
		'.mosdns-confirm-danger { background: #dc2626 !important; color: #fff !important; border: 1px solid #dc2626 !important; }',
		'.mosdns-confirm-danger:hover { background: #b91c1c !important; color: #fff !important; border-color: #b91c1c !important; }',
		'.mosdns-badge { display: inline-block; padding: 0.15em 0.55em; font-size: 0.75rem; font-weight: 600; border-radius: 4px; line-height: 1.25; text-align: center; white-space: nowrap; box-sizing: border-box; }',
		'.mosdns-status-badge { min-width: 68px; }',
		'.badge-danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; border: 1px solid rgba(239, 68, 68, 0.25); }',
		'.badge-teal { background: rgba(16, 185, 129, 0.12); color: #059669; border: 1px solid rgba(16, 185, 129, 0.25); }',
		'.badge-primary { background: rgba(59, 130, 246, 0.12); color: #2563eb; border: 1px solid rgba(59, 130, 246, 0.25); }',
		'.badge-neutral { background: rgba(107, 114, 128, 0.12); color: #4b5563; border: 1px solid rgba(107, 114, 128, 0.25); }',
		'.badge-qtype { font-family: monospace; font-size: 0.72rem; padding: 0.1em 0.4em; background: rgba(125,125,125,0.1); border-radius: 3px; opacity: 0.8; margin-left: 0.4rem; }',
		'.badge-pulse { animation: pulse 2s infinite; }',
		'.dns-latency-fastest { color: #10b981; font-weight: 600; }',
		'.dns-latency-fast { color: #059669; font-weight: 600; }',
		'.dns-latency-normal { color: #3b82f6; font-weight: 600; }',
		'.dns-latency-slow { color: #d97706; font-weight: 600; }',
		'.dns-latency-slower { color: #ea580c; font-weight: 600; }',
		'.dns-latency-timeout { color: #dc2626; font-weight: 600; }',
		'.mosdns-table td { vertical-align: middle !important; padding: 0.45rem 0.6rem !important; }',
		'.mosdns-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }',
		'.mosdns-log-row { cursor: pointer; transition: background 0.15s ease; }',
		'.mosdns-log-row:hover { background: rgba(125,125,125,0.05); }',
		'@media (max-width: 992px) {',
		'	.mosdns-table { display: block !important; width: 100% !important; border: none !important; }',
		'	.mosdns-table tbody { display: block !important; width: 100% !important; }',
		'	.mosdns-table .table-titles, .mosdns-table .col-client, .mosdns-table .col-answers { display: none !important; }',
		'	.mosdns-table .mosdns-log-row { display: grid !important; grid-template-columns: 1fr auto !important; grid-template-rows: auto auto !important; grid-template-areas: "domain status" "time latency" !important; align-items: center !important; padding: 0.6rem 0.75rem !important; border-bottom: 1px solid rgba(125,125,125,0.12) !important; border-radius: 6px !important; margin-bottom: 0.25rem !important; cursor: pointer !important; -webkit-tap-highlight-color: transparent !important; }',
		'	.mosdns-table .mosdns-log-row:active { background: rgba(125,125,125,0.1) !important; }',
		'	.mosdns-table .col-domain { grid-area: domain !important; display: flex !important; align-items: center !important; min-width: 0 !important; overflow: hidden !important; padding: 0 !important; border: none !important; }',
		'	.mosdns-table .col-domain .mosdns-mono { overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important; font-size: 0.88rem !important; font-weight: 600 !important; }',
		'	.mosdns-table .col-domain .badge-qtype { flex-shrink: 0 !important; margin-left: 0.35rem !important; font-size: 0.68rem !important; }',
		'	.mosdns-table .col-status { grid-area: status !important; display: flex !important; justify-content: flex-end !important; align-items: center !important; padding: 0 0 0 0.5rem !important; border: none !important; flex-shrink: 0 !important; }',
		'	.mosdns-table .col-status .mosdns-badge { font-size: 0.72rem !important; min-width: 62px !important; padding: 0.15em 0.4em !important; }',
		'	.mosdns-table .col-time { grid-area: time !important; display: block !important; font-size: 0.76rem !important; opacity: 0.6 !important; padding: 0.25rem 0 0 0 !important; border: none !important; white-space: nowrap !important; }',
		'	.mosdns-table .col-latency { grid-area: latency !important; display: block !important; text-align: right !important; font-size: 0.78rem !important; font-weight: 600 !important; padding: 0.25rem 0 0 0.5rem !important; border: none !important; white-space: nowrap !important; }',
		'	.mosdns-table .mosdns-empty-row { display: block !important; text-align: center !important; border-bottom: none !important; }',
		'	.mosdns-table .mosdns-empty-row .td { display: block !important; width: 100% !important; padding: 2rem 0 !important; border: none !important; }',
		'}',
		'.mosdns-modal-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.85rem; padding-bottom: 0.75rem; border-bottom: 1px solid rgba(125,125,125,0.15); flex-wrap: wrap; gap: 0.5rem; }',
		'.mosdns-modal-domain { font-size: 1.05rem; font-weight: 700; word-break: break-all; display: flex; align-items: center; flex-wrap: wrap; gap: 0.4rem; }',
		'.mosdns-modal-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 0.6rem; margin-bottom: 1rem; }',
		'.mosdns-modal-meta-item { background: var(--cb-card-2, rgba(125,125,125,0.04)); border: 1px solid var(--cb-card-edge, rgba(125,125,125,0.08)); border-radius: 6px; padding: 0.5rem 0.75rem; min-width: 0; overflow: hidden; }',
		'.mosdns-modal-meta-item .meta-label { font-size: 0.75rem; opacity: 0.6; margin-bottom: 0.2rem; font-weight: 600; }',
		'.mosdns-modal-meta-item .meta-val { font-size: 0.85rem; font-weight: 600; word-break: break-all; overflow-wrap: anywhere; }',
		'.mosdns-modal-section-title { font-size: 0.9rem; font-weight: 700; margin: 0.85rem 0 0.45rem 0; display: flex; align-items: center; justify-content: space-between; }',
		'.mosdns-answers-list { display: flex; flex-direction: column; gap: 0.35rem; max-height: 240px; overflow-y: auto; }',
		'.mosdns-answer-row { display: flex; justify-content: space-between; align-items: center; background: var(--cb-card-2, rgba(125,125,125,0.04)); border: 1px solid var(--cb-card-edge, rgba(125,125,125,0.08)); border-radius: 6px; padding: 0.4rem 0.65rem; gap: 0.5rem; font-size: 0.82rem; }',
		'.mosdns-answer-data { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }',
		'.mosdns-answer-ttl { font-size: 0.75rem; opacity: 0.65; white-space: nowrap; }',
		'.mosdns-action-btn { padding: 0.18rem 0.5rem !important; font-size: 0.72rem !important; line-height: 1.25 !important; border-radius: 4px !important; margin: 0 2px !important; cursor: pointer; transition: all 0.2s ease; font-weight: 600; text-decoration: none !important; display: inline-block; vertical-align: middle; }',
		'.btn-allow { background: rgba(16, 185, 129, 0.12) !important; color: #059669 !important; border: 1px solid rgba(16, 185, 129, 0.3) !important; }',
		'.btn-allow:hover { background: #059669 !important; color: #fff !important; }',
		'.btn-block { background: rgba(239, 68, 68, 0.12) !important; color: #dc2626 !important; border: 1px solid rgba(239, 68, 68, 0.3) !important; }',
		'.btn-block:hover { background: #dc2626 !important; color: #fff !important; }',
		'.mosdns-pagination-bar { display: flex !important; justify-content: space-between !important; align-items: center !important; margin-top: 0.5rem !important; padding: 0.75rem 0.5rem 0.25rem 0.5rem !important; border-top: 1px solid var(--border-color-medium, rgba(125,125,125,0.15)) !important; flex-wrap: wrap !important; gap: 0.5rem !important; box-sizing: border-box !important; width: 100% !important; }',
		'.mosdns-pagination-bar::after, .mosdns-pagination-bar::before { display: none !important; content: none !important; }',
		'.mosdns-pagination-info { display: inline-flex !important; align-items: center !important; font-size: 0.85rem !important; opacity: 0.85 !important; }',
		'.mosdns-pagination-btns { display: flex !important; gap: 0.5rem !important; margin-left: auto !important; }',
		'.mosdns-page-input { height: 24px !important; line-height: 22px !important; text-align: center !important; font-size: 0.82rem !important; font-weight: 600 !important; padding: 0 4px !important; margin: 0 4px !important; border: 1px solid rgba(125,125,125,0.3) !important; border-radius: 4px !important; background: var(--cb-field, #fff) !important; color: var(--cb-text, inherit) !important; color-scheme: inherit; display: inline-block !important; vertical-align: middle !important; box-sizing: border-box !important; transition: all 0.2s ease !important; }',
		'.mosdns-page-input:focus { border-color: #3b82f6 !important; box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25) !important; outline: none !important; }',
		'.mosdns-page-input::-webkit-outer-spin-button, .mosdns-page-input::-webkit-inner-spin-button { -webkit-appearance: none !important; margin: 0 !important; }',
		'.mosdns-page-input[type=number] { -moz-appearance: textfield !important; }',
		'@keyframes pulse { 0% { opacity: 1; } 50% { opacity: 0.4; } 100% { opacity: 1; } }',
		'@media (prefers-color-scheme: dark) {',
		'	.mosdns-pagination-bar { border-top-color: rgba(255,255,255,0.08) !important; }',
		'	.mosdns-page-input { border-color: var(--cb-border-strong, rgba(255,255,255,0.18)) !important; }',
		'	.mosdns-sparkline-tooltip { border-color: var(--cb-border-strong, rgba(255,255,255,0.15)); }',
		'	.mosdns-log-row:hover { background: rgba(255,255,255,0.04); }',
		'	.mosdns-log-row:active { background: rgba(255,255,255,0.08) !important; }',
		'	.mosdns-log-row { border-bottom-color: rgba(255,255,255,0.08) !important; }',
		'	.mosdns-cache-table th, .mosdns-cache-table td { border-bottom-color: rgba(255,255,255,0.08); }',
		'	.badge-danger { background: rgba(239, 68, 68, 0.2); color: #f87171; border-color: rgba(239, 68, 68, 0.35); }',
		'	.badge-teal { background: rgba(16, 185, 129, 0.2); color: #34d399; border-color: rgba(16, 185, 129, 0.35); }',
		'	.badge-primary { background: rgba(59, 130, 246, 0.2); color: #60a5fa; border-color: rgba(59, 130, 246, 0.35); }',
		'	.badge-neutral { background: rgba(156, 163, 175, 0.2); color: #9ca3af; border-color: rgba(156, 163, 175, 0.3); }',
		'	.btn-allow { background: rgba(16, 185, 129, 0.2) !important; color: #34d399 !important; border-color: rgba(16, 185, 129, 0.35) !important; }',
		'	.btn-allow:hover { background: #059669 !important; color: #fff !important; }',
		'	.btn-block { background: rgba(239, 68, 68, 0.2) !important; color: #f87171 !important; border-color: rgba(239, 68, 68, 0.35) !important; }',
		'	.btn-block:hover { background: #dc2626 !important; color: #fff !important; }',
		'	.mosdns-cache-flush, .mosdns-confirm-flush { background: #28a745 !important; color: #fff !important; border-color: #28a745 !important; }',
		'	.mosdns-cache-flush:hover, .mosdns-confirm-flush:hover { background: #28a745 !important; color: #fff !important; border-color: #28a745 !important; }',
		'	.mosdns-confirm-danger { background: #dc2626 !important; color: #fff !important; border-color: #dc2626 !important; }',
		'	.mosdns-confirm-danger:hover { background: #b91c1c !important; color: #fff !important; border-color: #b91c1c !important; }',
		'	.dns-latency-fastest { color: #34d399; }',
		'	.dns-latency-normal { color: #60a5fa; }',
		'	.dns-latency-timeout { color: #f87171; }',
		'}'
	].join('\n');

	document.head.appendChild(E('style', { id: 'mosdns-statistics-styles' }, css));
};

// 防抖：搜索框输入停止 delay 毫秒后才执行，避免每敲一个字符就发 RPC
const debounce = (fn, delay = 300) => {
	let timer;
	return (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), delay);
	};
};

// 把 ISO 时间截成 HH:MM:SS，仅用于表格的紧凑显示；解析失败则原样返回
const formatTimestamp = iso => {
	if (!iso) return '-';
	const d = new Date(iso);
	return isNaN(d) ? iso : d.toTimeString().slice(0, 8);
};

// 按耗时（毫秒）映射颜色类：<5ms 最快(绿) → ≥300ms 超时(红)
const getLatencyClass = elapsedMs => {
	const val = parseFloat(elapsedMs) || 0;
	if (val < 5)   return 'dns-latency-fastest';
	if (val < 20)  return 'dns-latency-fast';
	if (val < 50)  return 'dns-latency-normal';
	if (val < 100) return 'dns-latency-slow';
	if (val < 300) return 'dns-latency-slower';
	return 'dns-latency-timeout';
};

// 更新「自动刷新状态」徽章：仅在第 1 页、无搜索时显示 Live 动画，
// 其余（翻页/搜索）显示 Paused 并带上当前页码
const updateLiveStatusBadge = () => {
	if (!autoStatusBadge) return;
	const isLive = (pageIdx === 0 && !searchVal);
	const targetState = isLive ? 'live' : ('paused:' + pageIdx);

	if (currentBadgeState === targetState)
		return;

	currentBadgeState = targetState;

	if (isLive) {
		dom.content(autoStatusBadge, [
			E('span', { class: 'mosdns-badge badge-teal badge-pulse' }, _('● Live Auto-refresh'))
		]);
	} else {
		dom.content(autoStatusBadge, [
			E('span', { class: 'mosdns-badge badge-neutral' }, _('❚❚ Paused (Page %d)').format(pageIdx + 1))
		]);
	}
};

/* ===== 迷你趋势图（sparkline）=====
 * 用内联 SVG 画折线 + 渐变填充面积，返回带 update() 方法的容器。
 * 支持鼠标/触摸悬停：显示竖线、圆点和 tooltip（数值 + 时间）。
 * 折线用 Catmull-Rom 转三次贝塞尔做平滑，避免尖角。
 */
const createSparklineSVG = (strokeColor, fillGradId) => {
	const width = 300;
	const height = 44;
	const padTop = 4;
	const padBottom = 2;
	const drawHeight = height - padTop - padBottom;

	let coords = [];
	let isHovered = false;
	let currentIdx = -1;
	let hideTimer = null;

	const svgContainer = E('div', { class: 'mosdns-sparkline-wrap' });
	svgContainer.innerHTML =
		'<svg viewBox="0 0 ' + width + ' ' + height + '" class="mosdns-sparkline" preserveAspectRatio="none">' +
			'<defs>' +
				'<linearGradient id="' + fillGradId + '" x1="0" y1="0" x2="0" y2="1">' +
					'<stop offset="0%" stop-color="' + strokeColor + '" stop-opacity="0.30" />' +
					'<stop offset="100%" stop-color="' + strokeColor + '" stop-opacity="0.02" />' +
				'</linearGradient>' +
			'</defs>' +
			'<path class="spark-area-path" fill="url(#' + fillGradId + ')" />' +
			'<path class="spark-line-path" fill="none" stroke="' + strokeColor + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />' +
			'<g class="spark-hover-group" style="display: none;">' +
				'<line class="spark-hover-line" x1="0" y1="' + padTop + '" x2="0" y2="' + (height - padBottom) + '" stroke="' + strokeColor + '" stroke-width="1.2" stroke-dasharray="2 2" opacity="0.6" />' +
				'<circle class="spark-hover-dot" cx="0" cy="0" r="3.5" fill="' + strokeColor + '" stroke="#fff" stroke-width="1.5" />' +
			'</g>' +
			'<rect width="' + width + '" height="' + height + '" fill="transparent" class="spark-hover-hitbox" />' +
		'</svg>' +
		'<div class="mosdns-sparkline-tooltip" style="display: none;"></div>';

	const areaPath = svgContainer.querySelector('.spark-area-path');
	const linePath = svgContainer.querySelector('.spark-line-path');
	const hoverGroup = svgContainer.querySelector('.spark-hover-group');
	const hoverLine = svgContainer.querySelector('.spark-hover-line');
	const hoverDot = svgContainer.querySelector('.spark-hover-dot');
	const hitbox = svgContainer.querySelector('.spark-hover-hitbox');
	const tooltip = svgContainer.querySelector('.mosdns-sparkline-tooltip');

	// 在指定数据点显示悬停竖线、圆点和 tooltip；tooltip 靠近右边缘时自动翻到左侧
	const renderTooltipAndHover = idx => {
		if (idx < 0 || idx >= coords.length) return;
		const coord = coords[idx];
		if (!coord) return;

		hoverLine.setAttribute('x1', coord.x);
		hoverLine.setAttribute('x2', coord.x);
		hoverDot.setAttribute('cx', coord.x);
		hoverDot.setAttribute('cy', coord.y);
		hoverGroup.style.display = 'block';

		let timeStr = '-';
		if (coord.time) {
			const d = new Date(coord.time);
			if (!isNaN(d)) {
				const yyyy = d.getFullYear();
				const mm = String(d.getMonth() + 1).padStart(2, '0');
				const dd = String(d.getDate()).padStart(2, '0');
				const hh = String(d.getHours()).padStart(2, '0');
				const min = String(d.getMinutes()).padStart(2, '0');
				timeStr = `${yyyy}-${mm}-${dd} ${hh}:${min}`;
			} else if (coord.time.length >= 16 && coord.time.includes('T')) {
				timeStr = coord.time.slice(0, 10) + ' ' + coord.time.slice(11, 16);
			} else {
				timeStr = coord.time;
			}
		}

		tooltip.innerHTML =
			'<div style="font-weight: 700; color: ' + strokeColor + '; font-size: 0.82rem; line-height: 1.1;">' + coord.val.toLocaleString() + '</div>' +
			'<div style="font-size: 0.72rem; opacity: 0.75; margin-top: 0.15rem;">' + timeStr + '</div>';
		tooltip.style.display = 'block';

		const rect = svgContainer.getBoundingClientRect();
		const containerWidth = rect.width || width;
		const tooltipX = (coord.x / width) * containerWidth;
		const ratio = coord.x / width;

		if (ratio > 0.5) {
			tooltip.style.left = 'auto';
			tooltip.style.right = (containerWidth - tooltipX + 8) + 'px';
		} else {
			tooltip.style.left = (tooltipX + 8) + 'px';
			tooltip.style.right = 'auto';
		}
		tooltip.style.top = '-6px';
	};

	// 用新数据重绘折线。maxScale 用于让「总量/拦截/缓存」三张图共用同一纵轴刻度，
	// 便于视觉比较；不传时按本图最大值自适应。空数据补 24 个 0 点。
	const update = (dataItems, maxScale) => {
		let items = (dataItems && dataItems.length > 0) ? dataItems : [];
		if (!items.length) {
			items = new Array(24).fill(0).map(() => ({ time: '', val: 0 }));
		}
		if (items.length < 2) {
			items = [items[0] || { time: '', val: 0 }, items[0] || { time: '', val: 0 }];
		}

		const vals = items.map(i => i.val || 0);
		const maxVal = maxScale || Math.max(...vals, 1);
		const len = items.length;

		coords = items.map((item, idx) => {
			const x = (idx / (len - 1)) * width;
			const y = height - padBottom - ((item.val || 0) / maxVal) * drawHeight;
			return { x, y, time: item.time, val: item.val || 0 };
		});

		let pathD = 'M ' + coords[0].x.toFixed(1) + ',' + coords[0].y.toFixed(1);
		for (let i = 0; i < coords.length - 1; i++) {
			const p0 = coords[i === 0 ? 0 : i - 1];
			const p1 = coords[i];
			const p2 = coords[i + 1];
			const p3 = coords[i + 2 < coords.length ? i + 2 : i + 1];

			const cp1x = p1.x + (p2.x - p0.x) / 6;
			const cp1y = p1.y + (p2.y - p0.y) / 6;
			const cp2x = p2.x - (p3.x - p1.x) / 6;
			const cp2y = p2.y - (p3.y - p1.y) / 6;

			pathD += ' C ' + cp1x.toFixed(1) + ',' + cp1y.toFixed(1) + ' ' + cp2x.toFixed(1) + ',' + cp2y.toFixed(1) + ' ' + p2.x.toFixed(1) + ',' + p2.y.toFixed(1);
		}

		const areaD = pathD + ' L ' + width + ',' + height + ' L 0,' + height + ' Z';

		areaPath.setAttribute('d', areaD);
		linePath.setAttribute('d', pathD);

		if (isHovered && currentIdx >= 0) {
			renderTooltipAndHover(currentIdx);
		}
	};

	// 根据鼠标/手指的横坐标算出最近的数据点索引并触发 tooltip
	const onPositionMove = clientX => {
		if (hideTimer) {
			clearTimeout(hideTimer);
			hideTimer = null;
		}
		const rect = svgContainer.getBoundingClientRect();
		if (!rect.width || !coords.length) return;
		const mouseX = clientX - rect.left;
		const ratio = Math.max(0, Math.min(1, mouseX / rect.width));
		const idx = Math.round(ratio * (coords.length - 1));
		currentIdx = idx;
		isHovered = true;
		renderTooltipAndHover(idx);
	};

	// 隐藏 tooltip；delay>0 用于触摸结束后延迟隐藏（手指离开后还能看一会儿）
	const onLeave = (delay = 0) => {
		if (delay > 0) {
			if (hideTimer) clearTimeout(hideTimer);
			hideTimer = setTimeout(() => {
				isHovered = false;
				currentIdx = -1;
				hoverGroup.style.display = 'none';
				tooltip.style.display = 'none';
				hideTimer = null;
			}, delay);
		} else {
			if (hideTimer) {
				clearTimeout(hideTimer);
				hideTimer = null;
			}
			isHovered = false;
			currentIdx = -1;
			hoverGroup.style.display = 'none';
			tooltip.style.display = 'none';
		}
	};

	hitbox.addEventListener('mousemove', e => onPositionMove(e.clientX));
	hitbox.addEventListener('mouseenter', e => onPositionMove(e.clientX));
	hitbox.addEventListener('mouseleave', () => onLeave(0));

	hitbox.addEventListener('touchstart', e => {
		if (e.touches && e.touches.length > 0) {
			onPositionMove(e.touches[0].clientX);
		}
	}, { passive: true });

	hitbox.addEventListener('touchmove', e => {
		if (e.touches && e.touches.length > 0) {
			onPositionMove(e.touches[0].clientX);
		}
	}, { passive: true });

	hitbox.addEventListener('touchend', () => onLeave(1500), { passive: true });
	hitbox.addEventListener('touchcancel', () => onLeave(0), { passive: true });

	svgContainer.update = update;
	return svgContainer;
};

/* ===== 总览卡片 ===== */

// 一次性创建四张统计卡片的 DOM，并把需要定时更新的元素存入 statsElements
const createOverviewStatsDOM = () => {
	const metricTotal = E('div', { class: 'metric-val' }, '-');
	const subtextTotal = E('div', { class: 'subtext' }, '-');
	const sparklineTotal = createSparklineSVG('#3b82f6', 'spark-grad-total');
	const badgeQps = E('span', { class: 'mosdns-badge badge-teal badge-pulse' }, _('● Live') + ' - QPS');

	const badgeBlocked = E('span', { class: 'mosdns-badge badge-danger' }, '-');
	const metricBlocked = E('div', { class: 'metric-val', style: 'color: #dc2626;' }, '-');
	const sparklineBlocked = createSparklineSVG('#dc2626', 'spark-grad-blocked');

	const badgeCached = E('span', { class: 'mosdns-badge badge-teal' }, '-');
	const metricCached = E('div', { class: 'metric-val', style: 'color: #059669;' }, '-');
	const sparklineCached = createSparklineSVG('#059669', 'spark-grad-cached');

	const metricLatency = E('div', { class: 'metric-val', style: 'color: #2563eb;' }, '-');
	const subtextLatency = E('div', { class: 'subtext' }, _('Per-query speed'));

	const grid = E('div', { class: 'mosdns-grid' }, [
		E('div', { class: 'mosdns-stat-card' }, [
			E('div', {}, [
				E('div', { class: 'title-row' }, [
					E('span', {}, _('DNS Queries Total')),
					badgeQps
				]),
				metricTotal,
				subtextTotal
			]),
			sparklineTotal
		]),

		E('div', { class: 'mosdns-stat-card' }, [
			E('div', {}, [
				E('div', { class: 'title-row' }, [
					E('span', {}, _('Blocked by Filters')),
					badgeBlocked
				]),
				metricBlocked
			]),
			sparklineBlocked
		]),

		E('div', { class: 'mosdns-stat-card' }, [
			E('div', {}, [
				E('div', { class: 'title-row' }, [
					E('span', {}, _('Cached Queries')),
					badgeCached
				]),
				metricCached
			]),
			sparklineCached
		]),

		E('div', { class: 'mosdns-stat-card' }, [
			E('div', {}, [
				E('div', { class: 'title-row' }, [
					E('span', {}, _('Average Processing Time')),
					E('span', { class: 'mosdns-badge badge-primary' }, _('Latency'))
				]),
				metricLatency,
				subtextLatency
			])
		])
	]);

	statsElements = {
		grid,
		metricTotal,
		subtextTotal,
		sparklineTotal,
		badgeQps,
		badgeBlocked,
		metricBlocked,
		sparklineBlocked,
		badgeCached,
		metricCached,
		sparklineCached,
		metricLatency,
		subtextLatency
	};

	return grid;
};

// 用 RPC 返回的汇总数据 + 历史点更新卡片。API 不可达时显示警告而不是空白。
// 三张趋势图共用 baseMax 作为纵轴上限，保证数量级可比。
const updateOverviewStats = (stats, historyData) => {
	if (!stats || stats.error) {
		if (nodeStats) {
			dom.content(nodeStats, E('div', { class: 'alert-message warning' },
				_('MosDNS API is unreachable. Please ensure MosDNS is running and stats_api plugin is enabled.')));
			statsElements = null;
		}
		return;
	}

	if (!statsElements || !nodeStats.contains(statsElements.grid)) {
		dom.content(nodeStats, createOverviewStatsDOM());
	}

	const {
		total_queries: total = 0,
		blocked_queries: blocked = 0,
		cached_queries: cached = 0,
		blocked_percentage: blocked_pct = 0,
		cached_percentage: cached_pct = 0,
		avg_latency_ms: avg_ms = 0,
		qps = 0
	} = stats;

	const points = historyData?.points || [];
	const totalItems = points.map(p => ({ time: p.time, val: Number(p.total) || 0 }));
	const blockedItems = points.map(p => ({ time: p.time, val: Number(p.blocked) || 0 }));
	const cachedItems = points.map(p => ({ time: p.time, val: Number(p.cached) || 0 }));

	const baseMax = Math.max(...totalItems.map(i => i.val), 1);

	statsElements.metricTotal.textContent = total.toLocaleString();
	statsElements.subtextTotal.textContent = _('Avg Processing') + ': ' + avg_ms + ' ms';
	statsElements.sparklineTotal.update(totalItems, baseMax);
	statsElements.badgeQps.textContent = _('● Live') + ' ' + (qps || 0) + ' QPS';

	statsElements.badgeBlocked.textContent = blocked_pct + '%';
	statsElements.metricBlocked.textContent = blocked.toLocaleString();
	statsElements.sparklineBlocked.update(blockedItems, baseMax);

	statsElements.badgeCached.textContent = cached_pct + '%';
	statsElements.metricCached.textContent = cached.toLocaleString();
	statsElements.sparklineCached.update(cachedItems, baseMax);

	statsElements.metricLatency.textContent = avg_ms + ' ms';
};

/* ===== 缓存统计 ===== */

// 缓存命中与过期命中分开统计：MosDNS 的 hit_total 包含 lazy_hit_total，
// 因此普通命中数需要用 hit_total - lazy_hit_total；两个命中率都以 cache query_total 为分母。
const renderCacheStats = cacheStats => {
	const panel = E('div', { class: 'mosdns-rank-panel mosdns-cache-panel' },
		E('h4', { class: 'mosdns-cache-title' }, _('Cache Statistics')));

	if (!Array.isArray(cacheStats) || cacheStats.length === 0) {
		panel.appendChild(E('div', {
			style: 'padding: 1.25rem; text-align: center; opacity: 0.5; font-size: 0.85rem;'
		}, _('No cache statistics available')));
		return panel;
	}

	const formatRate = (part, total) => total > 0 ? ((part / total) * 100).toFixed(2) + '%' : '0.00%';

	const notifyCacheResult = (message, type) => {
		ui.addTimeLimitedNotification(null, E('p', message), 5000, type || 'info');
	};

	const flushCache = (btn, tag, label) => {
		if (!btn || btn.disabled)
			return;
		btn.disabled = true;
		return L.resolveDefault(callFlushCache(tag || ''), {})
			.then(res => {
				if (btn) btn.disabled = false;
				if (!res || res.success === false) {
					notifyCacheResult(_('Failed to flush cache: %s').format((res && res.error) || _('Unknown error')), 'error');
					return;
				}
				notifyCacheResult(_('Cache flushed: %s').format(label));
				lastCacheJson = '';
				pollScheduler();
			})
			.catch(e => {
				if (btn) btn.disabled = false;
				notifyCacheResult(_('Failed to flush cache: %s').format(e.message), 'error');
			});
	};

	const confirmFlushCache = (btn, tag, label) => {
		const message = tag
			? _('Flush cache "%s"? Its cached entries will be cleared, but cumulative statistics will not be reset.').format(label)
			: _('Flush all caches? All cached entries will be cleared, but cumulative statistics will not be reset.');
		ui.showModal(_('Flush Cache'), [
			E('p', {}, message),
			E('div', { class: 'right', style: 'margin-top: 1rem; display: flex; justify-content: flex-end; gap: 0.5rem;' }, [
				E('button', {
					class: 'btn cbi-button cbi-button-neutral',
					click: ui.hideModal
				}, _('Cancel')),
				E('button', {
					class: 'btn cbi-button cbi-button-apply mosdns-confirm-flush',
					click: () => {
						ui.hideModal();
						flushCache(btn, tag, label);
					}
				}, _('Confirm'))
			])
		]);
	};

	const createRow = (cache, isTotal) => {
		const total = Math.max(0, Number(cache.query_total) || 0);
		const hitTotal = Math.max(0, Number(cache.hit_total) || 0);
		const expired = Math.min(hitTotal, Math.max(0, Number(cache.lazy_hit_total) || 0));
		const normalHits = hitTotal - expired;
		const entries = Math.max(0, Number(cache.cache_size) || 0);
		const nameClass = isTotal ? 'mosdns-badge badge-teal' : 'mosdns-badge badge-primary';

		const flushLabel = _('Flush Cache');
		const flushTag = isTotal ? null : (cache.tag || '');

		return E('tr', isTotal ? { class: 'cache-total-row' } : {}, [
			E('td', { style: 'text-align: left;' }, E('span', { class: nameClass }, cache.tag || '-')),
			E('td', {}, total.toLocaleString()),
			E('td', {}, normalHits.toLocaleString()),
			E('td', {}, expired.toLocaleString()),
			E('td', {}, E('span', { class: 'mosdns-badge badge-teal', style: 'display: inline-block; width: 5.5em; text-align: center;' }, formatRate(normalHits, total))),
			E('td', {}, E('span', { class: 'mosdns-badge badge-neutral', style: 'display: inline-block; width: 5.5em; text-align: center;' }, formatRate(expired, total))),
			E('td', {}, entries.toLocaleString()),
			E('td', {}, E('button', {
				class: 'cbi-button cbi-button-apply mosdns-cache-flush',
				click: ev => confirmFlushCache(ev && ev.currentTarget, flushTag, cache.tag || flushLabel)
			}, flushLabel))
		]);
	};

	const header = E('tr', {}, [
		E('th', { style: 'text-align: left;' }, _('Cache Name')),
		E('th', {}, _('Requests')),
		E('th', {}, _('Cache Hits')),
		E('th', {}, _('Expired Hits')),
		E('th', {}, _('Cache Hit Rate')),
		E('th', {}, _('Expired Hit Rate')),
		E('th', {}, _('Cache Entries')),
		E('th', {}, _('Operation'))
	]);

	const allCaches = {
		tag: _('All Caches'),
		query_total: 0,
		hit_total: 0,
		lazy_hit_total: 0,
		cache_size: 0
	};
	cacheStats.forEach(cache => {
		allCaches.query_total += Math.max(0, Number(cache.query_total) || 0);
		allCaches.hit_total += Math.max(0, Number(cache.hit_total) || 0);
		allCaches.lazy_hit_total += Math.min(
			Math.max(0, Number(cache.hit_total) || 0),
			Math.max(0, Number(cache.lazy_hit_total) || 0)
		);
		allCaches.cache_size += Math.max(0, Number(cache.cache_size) || 0);
	});

	const rows = [createRow(allCaches, true)].concat(
		cacheStats.map(cache => createRow(cache, false))
	);

	panel.appendChild(E('div', { class: 'mosdns-cache-scroll' },
		E('table', { class: 'mosdns-cache-table' }, [
			E('thead', {}, header),
			E('tbody', {}, rows)
		])
	));

	return panel;
};

// 数据无变化时不重建表格，避免轮询期间影响用户滚动/选择。
const updateCacheStats = cacheStats => {
	const json = JSON.stringify(cacheStats || []);
	if (json === lastCacheJson)
		return;
	lastCacheJson = json;
	dom.content(nodeCache, renderCacheStats(cacheStats));
};

/* ===== 上游 DNS 统计 ===== */

// 上游统计：混合口径。Requests / Accepted / Accept Rate 来自查询日志（最近滚动窗口，三者同源）；
// Avg Response / Errors / Error Rate 来自 /metrics 累计计数器（按 tag 聚合，进程启动以来）。
// concurrent>1 的组每次查询会并发请求组内全部上游，请求数按组采纳总数推断。
const renderUpstreamStats = upstreamStats => {
	const panel = E('div', { class: 'mosdns-rank-panel mosdns-cache-panel' },
		E('h4', { class: 'mosdns-cache-title' }, _('Upstream Statistics')));

	if (!Array.isArray(upstreamStats) || upstreamStats.length === 0) {
		panel.appendChild(E('div', {
			style: 'padding: 1.25rem; text-align: center; opacity: 0.5; font-size: 0.85rem;'
		}, _('No upstream statistics available')));
		return panel;
	}

	const formatRate = v => (Number(v) || 0).toFixed(2) + '%';
	const formatMs = v => (v > 0) ? Number(v).toFixed(2) : '-';

	const header = E('tr', {}, [
		E('th', { style: 'text-align: left;' }, _('Name')),
		E('th', { style: 'text-align: left;' }, _('Upstream')),
		E('th', {}, _('Type')),
		E('th', {}, _('Avg Response (ms)')),
		E('th', {}, _('Requests')),
		E('th', {}, _('Accepted')),
		E('th', {}, _('Accept Rate')),
		E('th', {}, _('Upstream Errors')),
		E('th', {}, _('Upstream Error Rate'))
	]);

	const rows = upstreamStats.map(u => {
		return E('tr', {}, [
			E('td', { style: 'text-align: left;' }, u.upstream_tag || '-'),
			E('td', { style: 'text-align: left;' }, E('span', { class: 'mosdns-badge badge-primary' }, u.addr || '-')),
			E('td', {}, E('span', { class: 'mosdns-badge badge-neutral' }, u.protocol || '-')),
			E('td', {}, formatMs(u.avg_ms)),
			E('td', {}, (Number(u.requests) || 0).toLocaleString()),
			E('td', {}, (Number(u.accepted) || 0).toLocaleString()),
			E('td', {}, E('span', { class: 'mosdns-badge badge-teal', style: 'display: inline-block; width: 5.5em; text-align: center;' }, formatRate(u.accept_rate))),
			E('td', {}, (Number(u.errors) || 0).toLocaleString()),
			E('td', {}, E('span', { class: 'mosdns-badge badge-danger', style: 'display: inline-block; width: 5.5em; text-align: center;' }, formatRate(u.error_rate)))
		]);
	});

	panel.appendChild(E('div', { class: 'mosdns-cache-scroll' },
		E('table', { class: 'mosdns-cache-table' }, [
			E('thead', {}, header),
			E('tbody', {}, rows)
		])
	));
	return panel;
};
const updateUpstreamStats = upstreamStats => {
	const json = JSON.stringify(upstreamStats || []);
	if (json === lastUpstreamJson)
		return;
	lastUpstreamJson = json;
	dom.content(nodeUpstream, renderUpstreamStats(upstreamStats));
};

/* ===== 排行榜 ===== */

// 渲染三栏排行榜（热门域名 / 拦截域名 / 热门客户端），每条用相对宽度的背景条表示占比
const renderTopRankings = topData => {
	if (!topData || topData.error) return E('div', {});

	const { top_blocked = [], top_domains = [], top_clients = [] } = topData;

	// 渲染单个榜单；isClient=true 时把 client_ip 通过租约表换成主机名显示
	const renderList = (items, key, color, isClient = false) => {
		if (!items || !items.length) {
			return E('div', { style: 'padding: 1.5rem; text-align: center; opacity: 0.5; font-size: 0.85rem;' }, _('No data available'));
		}
		const maxCount = Math.max(...items.map(i => i.count || 1));
		return E('div', { style: 'display: flex; flex-direction: column;' },
			items.map(item => {
				let rawVal = item[key] || '-';
				let valText = rawVal;
				let valTitle = rawVal;
				if (isClient) {
					const clientInfo = getClientDisplay(rawVal);
					valText = clientInfo.display;
					valTitle = clientInfo.title;
				}
				const cnt = item.count || 0;
				const pct = Math.round((cnt / maxCount) * 100);

				return E('div', { class: 'mosdns-rank-item' }, [
					E('div', { class: 'mosdns-rank-bar', style: 'width: ' + pct + '%; background-color: ' + color + ';' }),
					E('span', {
						class: 'mosdns-mono',
						style: 'font-size: 0.82rem; z-index: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-right: 0.5rem;',
						title: valTitle
					}, valText),
					E('span', { class: 'mosdns-badge badge-neutral mosdns-mono', style: 'z-index: 1;' }, cnt.toLocaleString())
				]);
			})
		);
	};

	return E('div', { class: 'mosdns-rankings-grid' }, [
		E('div', { class: 'mosdns-rank-panel' }, [
			E('h4', { style: 'color: #2563eb;' }, [
				E('span', {}, _('Top Queried Domains')),
				E('span', { class: 'mosdns-badge badge-primary' }, top_domains.length)
			]),
			renderList(top_domains, 'domain', '#2563eb')
		]),
		E('div', { class: 'mosdns-rank-panel' }, [
			E('h4', { style: 'color: #dc2626;' }, [
				E('span', {}, _('Top Blocked Domains')),
				E('span', { class: 'mosdns-badge badge-danger' }, top_blocked.length)
			]),
			renderList(top_blocked, 'domain', '#dc2626')
		]),
		E('div', { class: 'mosdns-rank-panel' }, [
			E('h4', { style: 'color: #059669;' }, [
				E('span', {}, _('Top Clients')),
				E('span', { class: 'mosdns-badge badge-teal' }, top_clients.length)
			]),
			renderList(top_clients, 'client_ip', '#059669', true)
		])
	]);
};

// 合并排行榜数据里携带的租约信息，并用 JSON 比对跳过无变化重绘（减少轮询抖动）
const updateTopRankings = topData => {
	if (topData?.leases && typeof topData.leases === 'object') {
		clientLeases = Object.assign(clientLeases, topData.leases);
	}
	const json = JSON.stringify(topData || {});
	if (json === lastTopJson) return;
	lastTopJson = json;
	dom.content(nodeTop, renderTopRankings(topData));
};

/* ===== 从日志详情添加白名单/黑名单规则 ===== */

// 弹出输入框确认后，把域名写入白名单（permit）或黑名单（blocklist）。
// 同时做两件事：1) 目标文件去重追加；2) 从对立文件中删除同一域名，避免规则冲突。
const promptAddRule = (rawDomain, actionType) => {
	const cleanDomain = (rawDomain || '').replace(/\.+$/, '').trim().toLowerCase();
	if (!cleanDomain) {
		ui.addTimeLimitedNotification(null, E('p', _('Domain name cannot be empty.')), 5000, 'warning');
		return;
	}

	const isPermit = (actionType === 'permit' || actionType === 'allow' || actionType === 'whitelist');
	const targetFile = isPermit ? WHITELIST_FILE : BLOCKLIST_FILE;
	const targetName = isPermit ? _('White Lists') : _('Block Lists');
	const opposingFile = isPermit ? BLOCKLIST_FILE : WHITELIST_FILE;
	const opposingName = isPermit ? _('Block Lists') : _('White Lists');

	// 把一行规则规范化成纯域名：去掉注释、AdGuard 语法（||...^）和 domain:/full:/keyword: 前缀
	const cleanRuleLine = l => {
		let s = (l || '').trim().toLowerCase();
		if (!s || s.startsWith('#')) return null;
		s = s.replace(/^\|\|/, '').replace(/\^.*$/, '');
		s = s.replace(/^(domain|full|keyword):/, '');
		return s.replace(/\.+$/, '').trim();
	};

	const inputDomain = E('input', {
		class: 'cbi-input-text mosdns-statistics-modal-input',
		type: 'text',
		value: cleanDomain,
		style: 'width: 100%; font-family: monospace; font-size: 0.95rem; margin-top: 0.5rem;'
	});

	// 真正执行写文件：先读目标文件去重追加，再从对立文件过滤掉该域名
	const executeAddRule = () => {
		const domainToAdd = inputDomain.value.replace(/\.+$/, '').trim().toLowerCase();
		if (!domainToAdd) {
			ui.addTimeLimitedNotification(null, E('p', _('Domain name cannot be empty.')), 5000, 'warning');
			return;
		}

		ui.hideModal();

		fs.read(targetFile).then(content => {
			const rawLines = (content || '').split(/\r?\n/);
			const existingRules = rawLines.map(cleanRuleLine).filter(Boolean);
			const alreadyInTarget = existingRules.includes(domainToAdd);

			let appendPromise = Promise.resolve();
			if (!alreadyInTarget) {
				let newContent = (content || '').trimEnd();
				if (newContent.length > 0) {
					newContent += '\n' + domainToAdd + '\n';
				} else {
					newContent = '# MosDNS Rules\n' + domainToAdd + '\n';
				}
				appendPromise = fs.write(targetFile, newContent);
			}

			return appendPromise.then(() => {
				return fs.read(opposingFile).then(oppContent => {
					if (!oppContent) return;
					const oppLines = oppContent.split(/\r?\n/);
					let changed = false;
					const filtered = oppLines.filter(l => {
						const trimmed = l.trim().toLowerCase();
						const cleaned = cleanRuleLine(l);
						if (trimmed === domainToAdd || cleaned === domainToAdd) {
							changed = true;
							return false;
						}
						return true;
					});
					if (changed) {
						let oppNew = filtered.join('\n').trimEnd();
						if (oppNew.length > 0) oppNew += '\n';
						return fs.write(opposingFile, oppNew);
					}
				});
			});
		}).catch(err => {
			ui.addTimeLimitedNotification(null, E('p', _('Failed to update rule file: %s').format(err.message)), 5000, 'error');
		});
	};

	inputDomain.addEventListener('keydown', e => {
		if (e.key === 'Enter') {
			e.preventDefault();
			executeAddRule();
		}
	});

	const title = isPermit ? _('Add to Whitelist') : _('Add to Blocklist');
	const btnClass = isPermit ? 'cbi-button-save' : 'cbi-button-reset';

	ui.showModal(title, [
		E('div', { style: 'padding: 0.5rem 0;' }, [
			E('p', { style: 'margin-bottom: 0.5rem;' },
				isPermit
					? _('Add domain to the whitelist to permit DNS resolution:')
					: _('Add domain to the blocklist to block DNS resolution:')
			),
			E('label', { style: 'font-weight: 600; font-size: 0.85rem;' }, _('Domain:')),
			inputDomain,
			E('p', { class: 'cbi-value-description', style: 'margin-top: 0.4rem; font-size: 0.8rem; opacity: 0.7;' },
				_('Target file: %s (supports domain matching rules)').format(targetFile)
			)
		]),
		E('div', { class: 'right', style: 'margin-top: 1.25rem; display: flex; justify-content: flex-end; gap: 0.5rem;' }, [
			E('button', {
				class: 'btn cbi-button cbi-button-neutral',
				click: ui.hideModal
			}, _('Cancel')),
			E('button', {
				class: 'btn cbi-button ' + btnClass,
				click: executeAddRule
			}, _('Confirm'))
		])
	]);

	setTimeout(() => inputDomain.focus(), 100);
};

/* ===== 查询日志 ===== */

// 点击日志行后弹出的详情：状态徽章、客户端/时间/上游/命中规则、DNS 应答列表，
// 底部按当前是否拦截给出「放行」或「拦截」按钮，分别转入添加规则流程
const showLogDetailsModal = item => {
	let statusBadge;
	if (item.is_blocked) {
		statusBadge = E('span', { class: 'mosdns-badge badge-danger mosdns-status-badge' }, 'BLOCKED');
	} else if (item.is_cached) {
		statusBadge = E('span', { class: 'mosdns-badge badge-teal mosdns-status-badge' }, 'CACHED');
	} else if (item.status === 'NOERROR') {
		statusBadge = E('span', { class: 'mosdns-badge badge-primary mosdns-status-badge' }, 'NOERROR');
	} else {
		statusBadge = E('span', { class: 'mosdns-badge badge-neutral mosdns-status-badge' }, item.status || 'NOERROR');
	}

	const answersCount = (item.answers && item.answers.length) || 0;
	let answersContent;
	if (answersCount > 0) {
		answersContent = E('div', { class: 'mosdns-answers-list' },
			item.answers.map(a => E('div', { class: 'mosdns-answer-row' }, [
				E('div', { style: 'display: flex; align-items: center; gap: 0.5rem; overflow: hidden; flex: 1;' }, [
					E('span', { class: 'badge-qtype', style: 'margin: 0;' }, a.type || 'A'),
					E('span', { class: 'mosdns-mono mosdns-answer-data', title: a.data }, a.data)
				]),
				E('span', { class: 'mosdns-badge badge-neutral mosdns-mono mosdns-answer-ttl' }, 'TTL ' + a.ttl + 's')
			]))
		);
	} else {
		answersContent = E('div', {
			style: 'text-align: center; padding: 1.25rem; background: rgba(125,125,125,0.03); border: 1px dashed rgba(125,125,125,0.15); border-radius: 6px; opacity: 0.6; font-size: 0.85rem;'
		}, _('No DNS answer records returned.'));
	}

	const clientInfo = getClientDisplay(item.client_ip);

	const body = E('div', { style: 'padding: 0.25rem 0;' }, [
		E('div', { class: 'mosdns-modal-header' }, [
			E('div', { class: 'mosdns-modal-domain' }, [
				E('span', { class: 'mosdns-mono' }, item.domain || '-'),
				E('span', { class: 'badge-qtype' }, item.qtype || 'A')
			]),
			E('div', { style: 'display: flex; align-items: center; gap: 0.5rem;' }, [
				statusBadge,
				E('span', { class: 'mosdns-mono ' + getLatencyClass(item.elapsed_ms), style: 'font-size: 0.85rem;' }, item.elapsed_ms + ' ms')
			])
		]),

		E('div', { class: 'mosdns-modal-meta-grid' }, [
			E('div', { class: 'mosdns-modal-meta-item' }, [
				E('div', { class: 'meta-label' }, _('Client IP')),
				E('div', { class: 'meta-val mosdns-mono' }, clientInfo.display)
			]),
			E('div', { class: 'mosdns-modal-meta-item' }, [
				E('div', { class: 'meta-label' }, _('Time')),
				E('div', { class: 'meta-val mosdns-mono' }, formatTimestamp(item.timestamp) + (item.timestamp ? ' (' + item.timestamp.slice(0, 10) + ')' : ''))
			]),
			E('div', { class: 'mosdns-modal-meta-item' }, [
				E('div', { class: 'meta-label' }, _('Upstream')),
				E('div', { class: 'meta-val mosdns-mono', style: 'word-break: break-all;' }, item.upstream || '-')
			]),
			E('div', { class: 'mosdns-modal-meta-item' }, [
				E('div', { class: 'meta-label' }, _('Rule Hit')),
				E('div', { class: 'meta-val mosdns-mono', style: 'word-break: break-all;' }, item.rule || '-')
			])
		]),

		E('div', { class: 'mosdns-modal-section-title' }, [
			E('span', {}, _('Answers')),
			E('span', { class: 'mosdns-badge badge-neutral' }, answersCount)
		]),
		answersContent
	]);

	ui.showModal(_('Query Log Details'), [
		body,
		E('div', { class: 'right', style: 'margin-top: 1.25rem; display: flex; justify-content: space-between; align-items: center;' }, [
			item.is_blocked ? E('button', {
				class: 'btn cbi-button mosdns-action-btn btn-allow',
				style: 'padding: 0.35rem 0.75rem !important; font-size: 0.82rem !important;',
				click: () => {
					ui.hideModal();
					promptAddRule(item.domain, 'permit');
				}
			}, _('Permit')) : E('button', {
				class: 'btn cbi-button mosdns-action-btn btn-block',
				style: 'padding: 0.35rem 0.75rem !important; font-size: 0.82rem !important;',
				click: () => {
					ui.hideModal();
					promptAddRule(item.domain, 'intercept');
				}
			}, _('Intercept')),
			E('button', {
				class: 'btn cbi-button cbi-button-action',
				click: ui.hideModal
			}, _('Close'))
		])
	]);
};

// 渲染日志表格 + 分页条。页码输入框夹在翻译文案「Page %d / %d」中间，
// 所以用占位符 999999 拆分文案后把 input 插进去，保持多语言兼容。
const renderLogsTable = logsData => {
	const { total = 0, items = [] } = logsData || {};
	const totalPages = Math.ceil(total / PAGE_SIZE) || 1;

	const rows = items.map(item => {
		let statusBadge;
		if (item.is_blocked) {
			statusBadge = E('span', { class: 'mosdns-badge badge-danger mosdns-status-badge' }, 'BLOCKED');
		} else if (item.is_cached) {
			statusBadge = E('span', { class: 'mosdns-badge badge-teal mosdns-status-badge' }, 'CACHED');
		} else if (item.status === 'NOERROR') {
			statusBadge = E('span', { class: 'mosdns-badge badge-primary mosdns-status-badge' }, 'NOERROR');
		} else {
			statusBadge = E('span', { class: 'mosdns-badge badge-neutral mosdns-status-badge' }, item.status || 'NOERROR');
		}

		const answersText = (item.answers && item.answers.length > 0)
			? item.answers.map(a => a.data + ' (' + a.type + ')').join(', ')
			: '-';

		const clientInfo = getClientDisplay(item.client_ip);

		return E('tr', {
			class: 'tr mosdns-log-row',
			title: _('Click to view full details'),
			click: () => showLogDetailsModal(item)
		}, [
			E('td', { class: 'td col-time', style: 'font-size: 0.82rem; opacity: 0.7; white-space: nowrap;' }, formatTimestamp(item.timestamp)),
			E('td', {
				class: 'td col-client mosdns-mono',
				style: 'font-size: 0.82rem; max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
				title: clientInfo.title
			}, clientInfo.display),
			E('td', { class: 'td col-domain', style: 'max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;', title: item.domain || '-' }, [
				E('span', { class: 'mosdns-mono', style: 'font-weight: 600;' }, item.domain || '-'),
				E('span', { class: 'badge-qtype' }, item.qtype || 'A')
			]),
			E('td', { class: 'td col-status' }, statusBadge),
			E('td', {
				class: 'td col-answers mosdns-mono',
				style: 'font-size: 0.82rem; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
				title: _('Click to view full details')
			}, answersText),
			E('td', { class: 'td col-latency mosdns-mono ' + getLatencyClass(item.elapsed_ms), style: 'text-align: right; font-size: 0.82rem;' }, item.elapsed_ms + ' ms')
		]);
	});

	if (!rows.length) {
		rows.push(E('tr', { class: 'tr mosdns-empty-row' }, [
			E('td', { class: 'td', colspan: 6, style: 'text-align: center; opacity: 0.5; padding: 2rem;' }, _('No query log entries found.'))
		]));
	}

		const inputWidth = Math.max(46, (String(totalPages).length * 8 + 18)) + 'px';
		const pageInput = E('input', {
			type: 'number',
			class: 'cbi-input-text mosdns-page-input',
			min: 1,
			max: totalPages,
			value: pageIdx + 1,
			style: `width: ${inputWidth};`,
			title: _('Enter page number and press Enter to jump')
		});

		const doJump = () => {
			const val = parseInt(pageInput.value, 10);
			if (isNaN(val)) {
				pageInput.value = pageIdx + 1;
				return;
			}
			const targetPage = Math.max(1, Math.min(totalPages, val));
			pageInput.value = targetPage;
			if (targetPage - 1 !== pageIdx) {
				pageIdx = targetPage - 1;
				updateLiveStatusBadge();
				refreshLogs();
			}
		};

		pageInput.addEventListener('keydown', ev => {
			if (ev.key === 'Enter') {
				ev.preventDefault();
				pageInput.blur();
			}
		});

		pageInput.addEventListener('focus', () => {
			pageInput.select();
		});

		pageInput.addEventListener('blur', () => {
			doJump();
		});

		const pageParts = _('Page %d / %d (%d entries)').format(999999, totalPages, total).split('999999');
		const paginationLabel = E('div', {
			class: 'mosdns-pagination-info'
		}, [
			pageParts[0] || '',
			pageInput,
			pageParts[1] || ''
		]);

		return E('div', {}, [
			E('table', { class: 'table cbi-section-table mosdns-table', style: 'margin-top: 0.25rem; margin-bottom: 0;' }, [
				E('tr', { class: 'tr table-titles' }, [
					E('th', { class: 'th col-time', style: 'width: 85px;' }, _('Time')),
					E('th', { class: 'th col-client', style: 'width: 125px;' }, _('Client IP')),
					E('th', { class: 'th col-domain' }, _('Domain & Record')),
					E('th', { class: 'th col-status', style: 'width: 90px;' }, _('Status')),
					E('th', { class: 'th col-answers' }, _('Answers')),
					E('th', { class: 'th col-latency', style: 'width: 95px; text-align: right;' }, _('Elapsed'))
				]),
				...rows
			]),

			E('div', {
				class: 'mosdns-pagination-bar'
			}, [
				paginationLabel,
				E('div', { class: 'mosdns-pagination-btns' }, [
					E('button', {
						class: 'btn cbi-button cbi-button-action',
						disabled: pageIdx === 0 ? 'disabled' : null,
						click: () => {
							if (pageIdx > 0) {
								pageIdx--;
								updateLiveStatusBadge();
								refreshLogs();
							}
						}
					}, _('Previous')),
					E('button', {
						class: 'btn cbi-button cbi-button-action',
						disabled: (pageIdx + 1) >= totalPages ? 'disabled' : null,
						click: () => {
							if ((pageIdx + 1) < totalPages) {
								pageIdx++;
								updateLiveStatusBadge();
								refreshLogs();
							}
						}
					}, _('Next'))
				])
			])
		]);
};

/* ===== 定时轮询与手动刷新 ===== */

// 轮询任务：并发拉取汇总/排行榜/历史，日志仅在「第 1 页 + 无搜索」时一并拉取，
// 避免用户翻页或搜索时被自动刷新打断。日志内容无变化时不重绘 DOM。
const pollScheduler = async () => {
	try {
		// 汇总/排行榜/历史三者并发。日志必须先用 get_stats 的 total_queries 做前置判断，
		// 因此放在拿到 stats 之后再决定是否发起，避免无新查询时白跑一次 QueryLogs。
		const results = await Promise.all([
			callGetStats(),
			callGetTop(10),
			callGetHistory(24)
		]);

		updateOverviewStats(results[0], results[2]);
		updateCacheStats(results[0]?.cache_stats || []);
		updateUpstreamStats(results[0]?.upstream_stats || []);
		updateTopRankings(results[1]);

		const shouldRefreshLogs = (pageIdx === 0 && !searchVal);
		if (shouldRefreshLogs) {
			const total = Number(results[0]?.total_queries ?? 0);
			// 前置判断：累计查询数未变化说明没有新日志，直接跳过 callGetLogs，
			// 省掉后端 QueryLogs 的 JSON 构造与内存分配。lastLogsTotal 为 null
			// （首屏 / 清空后）时强制拉一次，确保显示与后端同步。
			if (lastLogsTotal === null || total !== lastLogsTotal) {
				const logSeq = ++logsReqSeq;
				const logs = await callGetLogs(PAGE_SIZE, 0, '', filterVal);
				// 只接受最新发出的日志请求；用户切换筛选后，旧的轮询结果可能晚到，
				// 若不过滤会把 "all" 的旧结果盖到 "blocked/cached" 新结果上。
				// 基准只在日志成功返回且未被更新的请求覆盖时才推进，失败则下轮重试。
				if (logs && logSeq === logsReqSeq) {
					lastLogsTotal = total;
					const json = JSON.stringify(logs);
					if (json !== lastLogsJson) {
						lastLogsJson = json;
						dom.content(nodeLogs, renderLogsTable(logs));
					}
				}
			}
		}
		updateLiveStatusBadge();
	} catch (e) {
	}
};

// 手动按当前 pageIdx/searchVal/filterVal 重新拉取日志（翻页、搜索、过滤、跳页时调用）
const refreshLogs = async () => {
	const seq = ++logsReqSeq;
	try {
		const logs = await callGetLogs(PAGE_SIZE, pageIdx * PAGE_SIZE, searchVal, filterVal);
		if (seq !== logsReqSeq)
			return;
		lastLogsJson = JSON.stringify(logs || {});
		dom.content(nodeLogs, renderLogsTable(logs));
		updateLiveStatusBadge();
	} catch (e) {
		if (seq !== logsReqSeq)
			return;
		ui.addTimeLimitedNotification(null, E('p', [_('Failed to update query logs:'), ' ', e.message]), 5000, 'error');
	}
};

/* ===== LuCI View 生命周期 ===== */
return view.extend({
	// 首屏不再等待多个内核 API 请求：直接返回空占位数据让骨架立即渲染，
	// 真实数据由 render() 末尾的 pollScheduler() 异步填充（租约也由其合并）。
	// 顺序与 render(data) 里的下标对应：[0] 汇总 [1] 排行榜 [2] 日志 [3] 历史 [4] 租约。
	async load() {
		return [ {}, {}, {}, {}, {} ];
	},

	// 渲染页面结构并绑定搜索/过滤/回首页/清空日志等控件，最后注册轮询任务。
	// 末尾三个 null 是显式关闭 LuCI 默认的保存/应用/重置按钮栏（本页无 UCI 配置）。
	render(data) {
		injectStyles();

		statsElements = null;
		currentBadgeState = null;
		lastCacheJson = '';
		lastUpstreamJson = '';
		lastTopJson = '';
		lastLogsJson = '';
		lastLogsTotal = null;   // 首屏强制拉一次日志，与后端 total_queries 对齐基准
		clientLeases = {};

		if (data[4]?.leases) {
			clientLeases = Object.assign(clientLeases, data[4].leases);
		}
		if (data[1]?.leases) {
			clientLeases = Object.assign(clientLeases, data[1].leases);
		}

		nodeStats = E('div', { id: 'overview-stats', style: 'margin-top: 0.75rem;' });
		nodeCache = E('div', { id: 'cache-stats' });
		nodeUpstream = E('div', { id: 'upstream-stats' });
		nodeTop = E('div', { id: 'top-rankings' });
		nodeLogs = E('div', { id: 'logs-table' });
		autoStatusBadge = E('div', { style: 'display: inline-block;' });

		updateOverviewStats(data[0], data[3]);
		updateCacheStats(data[0]?.cache_stats || []);
		updateUpstreamStats(data[0]?.upstream_stats || []);
		updateTopRankings(data[1]);
		lastLogsJson = JSON.stringify(data[2] || {});
		dom.content(nodeLogs, renderLogsTable(data[2]));
		updateLiveStatusBadge();

		const searchInput = E('input', {
			type: 'text',
			class: 'cbi-input-text',
			placeholder: _('Search domain or client IP...'),
			style: 'min-width: 220px;'
		});
		searchInput.addEventListener('input', debounce(() => {
			searchVal = searchInput.value.trim();
			pageIdx = 0;
			updateLiveStatusBadge();
			refreshLogs();
		}, 300));

		const filterSelect = E('select', { class: 'cbi-input-select' }, [
			E('option', { value: 'all', selected: filterVal === 'all' ? 'selected' : null }, _('All Queries')),
			E('option', { value: 'blocked', selected: filterVal === 'blocked' ? 'selected' : null }, _('Blocked Only')),
			E('option', { value: 'cached', selected: filterVal === 'cached' ? 'selected' : null }, _('Cached Only'))
		]);
		filterSelect.addEventListener('change', () => {
			filterVal = filterSelect.value;
			pageIdx = 0;
			updateLiveStatusBadge();
			refreshLogs();
		});

		const resetPageBtn = E('button', {
			class: 'cbi-button cbi-button-apply',
			click: () => {
				searchInput.value = '';
				searchVal = '';
				filterSelect.value = 'all';
				filterVal = 'all';
				pageIdx = 0;
				updateLiveStatusBadge();
				refreshLogs();
			}
		}, _('First Page / Resume'));

		const clearBtn = E('button', {
			class: 'btn cbi-button cbi-button-remove',
			style: 'margin-left: auto;'
		}, _('Clear query logs'));

		clearBtn.addEventListener('click', () => {
			ui.showModal(_('Clear query logs'), [
				E('p', {}, _('Are you sure you want to clear all real-time query logs and top rankings?')),
				E('div', { class: 'right', style: 'margin-top: 1rem;' }, [
					E('button', {
						class: 'btn cbi-button cbi-button-neutral',
						click: ui.hideModal
					}, _('Cancel')),
					' ',
					E('button', {
						class: 'btn cbi-button mosdns-confirm-danger',
						click: async () => {
							ui.hideModal();
							try {
								const res = await callClearQueryLogs();
								if (res?.success) {
									ui.addTimeLimitedNotification(null, E('p', _('Query logs cleared successfully.')), 5000, 'info');
									pageIdx = 0;
									// 清空后累计查询数可能被清零，重置基准确保无论后端是否重置 total 都重新拉取
									lastLogsTotal = null;
									await pollScheduler();
									await refreshLogs();
								} else {
									ui.addTimeLimitedNotification(null, E('p', [_('Failed to clear query logs:'), ' ', res?.error || '']), 5000, 'error');
								}
							} catch (e) {
								ui.addTimeLimitedNotification(null, E('p', e.message), 5000, 'error');
							}
						}
					}, _('Confirm'))
				])
			]);
		});

		const controlBar = E('div', { style: 'display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; margin-bottom: 0.75rem;' }, [
			searchInput,
			filterSelect,
			resetPageBtn,
			autoStatusBadge,
			clearBtn
		]);

		poll.add(pollScheduler);
		// 首屏立即异步拉一次真实数据（不阻塞页面渲染），随后交给 poll 定时刷新。
		pollScheduler();

		// 标题行右侧：清空数据统计（二次确认后调用后端 clear_stats）
		const clearStatsBtn = E('button', {
			class: 'btn cbi-button mosdns-confirm-danger'
		}, _('Clear Statistics'));

		clearStatsBtn.addEventListener('click', () => {
			ui.showModal(_('Clear Statistics'), [
				E('p', {}, _('Are you sure you want to clear all statistics?')),
				E('p', { style: 'font-size:0.85rem;opacity:0.7;margin-top:0.5rem;' },
					_('This resets cumulative query counts, latency, QPS, top rankings, historical trends, and real-time query logs. This cannot be undone. If stats_api persistence is enabled, the stored file will also be cleared.')),
				E('div', { class: 'right', style: 'margin-top:1rem;' }, [
					E('button', {
						class: 'btn cbi-button cbi-button-neutral',
						click: ui.hideModal
					}, _('Cancel')),
					' ',
					E('button', {
						class: 'btn cbi-button mosdns-confirm-danger',
						click: async () => {
							ui.hideModal();
							try {
								const res = await callClearStats();
								if (res && res.success) {
									ui.addTimeLimitedNotification(null, E('p', res.message || _('Statistics cleared.')), 5000, 'info');
									pageIdx = 0;
									lastLogsTotal = null;
									lastLogsJson = '';
									lastTopJson = '';
									await pollScheduler();
									await refreshLogs();
								} else {
									ui.addTimeLimitedNotification(null, E('p', [_('Failed to clear statistics:'), (res && res.error) || _('Unknown error')]), 5000, 'error');
								}
							} catch (e) {
								ui.addTimeLimitedNotification(null, E('p', e.message), 5000, 'error');
							}
						}
					}, _('Confirm'))
				])
			]);
		});

		return E('div', { class: 'cbi-map mosdns-statistics-page' }, [
			E('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;' }, [
				E('h2', { name: 'content', style: 'margin:0;' }, '%s - %s'.format(_('MosDNS'), _('Statistics'))),
				clearStatsBtn
			]),
			nodeStats,
			nodeCache,
			nodeUpstream,
			nodeTop,
			E('div', { class: 'cbi-section' }, [
				E('h3', {}, _('Real-time Query Logs')),
				controlBar,
				nodeLogs
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
