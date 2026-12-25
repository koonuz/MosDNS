/*
 * MosDNS 自动学习页面（LuCI View）
 *
 * 展示内核 query_set 插件通过自动学习学到的域名及其状态：
 *   - 扫描 config_custom.yaml 里所有 type: query_set 的插件
 *   - 通过 rpcd 的 luci.mosdns.query_set_list 转调内核 HTTP API
 *     /plugins/<tag>/status 与 /plugins/<tag>/show 取数
 *   - 每个插件一块面板：状态概览 + 条目表格
 *     (domain / first / last / hits / 剩余 TTL / 状态)
 *   - 表格固定 10 条/页，各插件独立翻页与独立排序，互不干扰
 *
 * 说明：内核 /show 端点设计上会过滤掉已过期条目（过期即从列表消失），
 * 因此本页不显示"已过期"列，改为按 remaining_ttl 显示剩余时长并按
 * 阈值标注"即将过期"；累计过期数由 /status 的 expired_total 提供。
 *
 * 数据来源：luci.mosdns RPC（query_set_list）
 * 刷新机制：poll.add 定时轮询，由 LuCI 右上角「刷新 / 已暂停」全局控制。
 */
'use strict';
'require dom';
'require poll';
'require rpc';
'require ui';
'require view';

/* ===== RPC 声明 ===== */
const callQuerySetList = rpc.declare({
	object: 'luci.mosdns',
	method: 'query_set_list',
	params: ['limit', 'sort', 'order'],
	expect: { '': {} }
});

const callQuerySetFlush = rpc.declare({
	object: 'luci.mosdns',
	method: 'query_set_flush',
	params: ['tag'],
	expect: { '': {} }
});

const callAutolearnTitlesSave = rpc.declare({
	object: 'luci.mosdns',
	method: 'autolearn_titles_save',
	params: ['titles'],
	expect: { '': {} }
});

/* ===== 模块级状态 ===== */
let lastJson = '';
let lastData = null;
let nodeRoot;

// 自定义标题以本地为准：保存时先改这里即时重绘，写盘放到后台异步进行，
// 自动轮询只更新数据、不覆盖标题，避免标题被回写或延迟显示。
const localTitles = {};

// 每个插件独立的排序状态：{ [tag]: { key, dir } }，互不干扰
// 表格默认排序：Hits 降序（与后端取数顺序一致）
const DEFAULT_SORT = { key: 'hits', dir: 'desc' };
const pluginSort = {};
const getPluginSort = (tag) => pluginSort[tag] || DEFAULT_SORT;

// 每个插件独立的分页：固定 10 条/页，页码从 1 开始
const PAGE_SIZE = 10;
const pluginPage = {};
const getPluginPage = (tag) => pluginPage[tag] || 1;

// 每个插件独立的域名搜索关键字（大小写不敏感，空格分隔多个关键字需同时命中）
const pluginSearch = {};
const getPluginSearch = (tag) => pluginSearch[tag] || '';

// 表头列 -> 排序取值字段。remaining_ttl = last + ttl - now，
// 同一插件内 ttl 固定，故"剩余TTL"按 last 排即等价。"状态"列不参与排序。
const SORT_COLUMNS = [
	{ key: 'domain', field: 'domain', label: () => _('Domain') },
	{ key: 'first',  field: 'first',  label: () => _('Domain Memory Time') },
	{ key: 'last',   field: 'last',   label: () => _('Last Query Time') },
	{ key: 'hits',   field: 'hits',   label: () => _('Query Count') },
	{ key: 'ttl',    field: 'last',   label: () => _('Time Remaining') },
	{ key: 'status', field: 'last',   label: () => _('Status'), sortable: false }
];

// 对单个插件的条目本地排序
const sortEntries = (entries, key, dir) => {
	if (!entries || !entries.length) return entries || [];
	const field = (SORT_COLUMNS.find(c => c.key === key) || {}).field || 'hits';
	const sign = (dir === 'asc') ? 1 : -1;
	return entries.slice().sort((a, b) => {
		if (field === 'domain') {
			const av = String(a.domain || '').toLowerCase();
			const bv = String(b.domain || '').toLowerCase();
			return av < bv ? -sign : (av > bv ? sign : 0);
		}
		const av = Number(a[field] != null ? a[field] : 0);
		const bv = Number(b[field] != null ? b[field] : 0);
		return (av - bv) * sign;
	});
};

// 点击排序箭头：只更新该插件的排序状态，本地重绘，不影响其它插件。
// 再次点击当前已生效的箭头 => 恢复该表格默认排序（Hits 降序）。
const onSortClick = (tag, key, dir) => {
	const cur = getPluginSort(tag);
	pluginSort[tag] = (cur.key === key && cur.dir === dir)
		? { key: DEFAULT_SORT.key, dir: DEFAULT_SORT.dir }
		: { key: key, dir: dir };
	// 换排序/重置后回到该插件第 1 页，其它插件页码不变
	pluginPage[tag] = 1;
	dom.content(nodeRoot, renderPage(lastData));
};

const goPluginPage = (tag, page) => {
	pluginPage[tag] = page;
	if (nodeRoot)
		dom.content(nodeRoot, renderPage(lastData));
};

// 单个插件的翻页条：与统计页「实时查询日志」一致——
// 左侧「第 [页码输入] / 总页数（记录数）」，右侧「上一页 / 下一页」。
const renderPager = (tag, page, totalPages, total) => {
	const inputWidth = Math.max(46, (String(totalPages).length * 8 + 18)) + 'px';
	const pageInput = E('input', {
		type: 'number',
		class: 'cbi-input-text mosdns-page-input',
		min: 1,
		max: totalPages,
		value: page,
		style: 'width: %s;'.format(inputWidth),
		title: _('Enter page number and press Enter to jump')
	});

	const doJump = () => {
		const val = parseInt(pageInput.value, 10);
		if (isNaN(val)) {
			pageInput.value = page;
			return;
		}
		const targetPage = Math.max(1, Math.min(totalPages, val));
		pageInput.value = targetPage;
		if (targetPage !== page)
			goPluginPage(tag, targetPage);
	};

	pageInput.addEventListener('keydown', (ev) => {
		if (ev.key === 'Enter') {
			ev.preventDefault();
			pageInput.blur();
		}
	});
	pageInput.addEventListener('focus', () => pageInput.select());
	pageInput.addEventListener('blur', () => doJump());

	const pageParts = _('Page %d / %d (%d entries)').format(999999, totalPages, total).split('999999');
	const paginationLabel = E('div', { class: 'mosdns-pagination-info' }, [
		pageParts[0] || '',
		pageInput,
		pageParts[1] || ''
	]);

	return E('div', { class: 'mosdns-pagination-bar' }, [
		paginationLabel,
		E('div', { class: 'mosdns-pagination-btns' }, [
			E('button', {
				class: 'btn cbi-button cbi-button-action',
				disabled: page <= 1 ? 'disabled' : null,
				click: () => { if (page > 1) goPluginPage(tag, page - 1); }
			}, _('Previous')),
			E('button', {
				class: 'btn cbi-button cbi-button-action',
				disabled: page >= totalPages ? 'disabled' : null,
				click: () => { if (page < totalPages) goPluginPage(tag, page + 1); }
			}, _('Next'))
		])
	]);
};

// 生成一个排序箭头（上=升序 / 下=降序），当前插件当前方向高亮
const sortArrow = (tag, col, dir) => {
	const cur = getPluginSort(tag);
	const active = (cur.key === col.key && cur.dir === dir);
	return E('span', {
		'class': 'mosdns-al-arrow mosdns-al-arrow-' + dir + (active ? ' mosdns-al-arrow-on' : ''),
		'title': dir === 'asc' ? _('Sort ascending') : _('Sort descending'),
		'click': (ev) => { ev.stopPropagation(); onSortClick(tag, col.key, dir); }
	});
};

// 生成表头单元格：标题 + 右侧上/下两个箭头
const sortableTh = (tag, col) => {
	return E('th', { 'class': 'mosdns-al-sorted-column' }, [
		E('span', { 'class': 'mosdns-al-th-label' }, col.label()),
		E('span', { 'class': 'mosdns-al-arrows' }, [
			sortArrow(tag, col, 'asc'),
			sortArrow(tag, col, 'desc')
		])
	]);
};

const ensureThemeStyles = () => {
	if (document.getElementById('mosdns-autolearn-theme'))
		return;
	const link = E('link', {
		id: 'mosdns-autolearn-theme',
		rel: 'stylesheet',
		href: L.resource('view/mosdns/autolearn.css')
	});
	document.head.appendChild(link);
};

const injectStyles = () => {
	ensureThemeStyles();
	if (document.getElementById('mosdns-autolearn-styles'))
		return;

	const css = [
		'.mosdns-autolearn-panel { background: var(--mosdns-card); border: 1px solid var(--mosdns-border); border-radius: 8px; padding: 1rem 1.1rem; box-shadow: var(--mosdns-shadow); margin-bottom: 1.25rem; }',
		'.mosdns-autolearn-panel input.cbi-input-text, .mosdns-al-title-input { background: var(--mosdns-field) !important; color: var(--mosdns-text) !important; border: 1px solid var(--mosdns-border-strong) !important; color-scheme: inherit; }',
		'.mosdns-autolearn-panel h3 { margin: 0 0 0.75rem 0; font-size: 1rem; font-weight: 600; display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }',
		'.mosdns-al-clear-btn { font-size: 0.78rem; padding: 0.2rem 0.6rem; line-height: 1.4; background: #dc2626 !important; color: #fff !important; border: 1px solid #dc2626 !important; }',
		'.mosdns-al-clear-btn:hover, .mosdns-al-clear-btn:focus { background: #b91c1c !important; color: #fff !important; border-color: #b91c1c !important; }',
		'.mosdns-al-confirm-btn { background: #dc2626 !important; color: #fff !important; border: 1px solid #dc2626 !important; }',
		'.mosdns-al-confirm-btn:hover, .mosdns-al-confirm-btn:focus { background: #b91c1c !important; color: #fff !important; border-color: #b91c1c !important; }',
		'.mosdns-al-save-btn { background:#28a745 none !important; color:#fff !important; border-color:#28a745 !important; }',
		'.mosdns-al-save-btn:hover, .mosdns-al-save-btn:focus { background:#28a745 none !important; color:#fff !important; border-color:#28a745 !important; }',
		'.mosdns-al-title-btn { display: inline-flex; align-items: center; justify-content: center; height: 20.6px; min-height: 0; box-sizing: border-box; padding: 0 0.5rem; font-size: 0.78rem; line-height: 1; white-space: nowrap; border-radius: 4px; }',
		'.mosdns-al-fileline { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; margin-bottom: 0.75rem; }',
		'.mosdns-al-filepath { font-size: 0.8rem; opacity: 0.65; word-break: break-all; min-width: 0; flex: 1 1 auto; }',
		'.mosdns-al-search-wrap { display: flex; align-items: center; gap: 0.35rem; flex: 0 0 auto; max-width: 55%; }',
		'.mosdns-al-search { width: 200px; max-width: 100%; min-width: 0; flex: 1 1 auto; font-size: 0.82rem; height: auto; padding: 0.25rem 0.5rem; box-sizing: border-box; }',
		'.mosdns-al-reset-btn { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 28px; height: 28px; padding: 0; line-height: 1; cursor: pointer; border: 1px solid rgba(125,125,125,0.3); border-radius: 4px; background: transparent; color: inherit; }',
		'.mosdns-al-reset-btn:hover { background: rgba(125,125,125,0.1); }',
		'.mosdns-al-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.6rem; margin-bottom: 0.9rem; }',
		'.mosdns-al-meta-item { background: rgba(125,125,125,0.04); border: 1px solid rgba(125,125,125,0.08); border-radius: 6px; padding: 0.8rem 0.9rem; min-width: 0; overflow: hidden; }',
		'.mosdns-al-meta-item .meta-label { font-size: 0.85rem; opacity: 0.6; margin-bottom: 0.3rem; font-weight: 600; }',
		'.mosdns-al-meta-item .meta-val { font-size: 1.25rem; font-weight: 700; word-break: break-all; }',
		'.mosdns-al-meta-item .meta-val.meta-green { color: #059669; }',
		'.mosdns-al-meta-item .meta-val.meta-orange { color: #d97706; }',
		'.mosdns-al-meta-item .meta-val.meta-red { color: #dc2626; }',
		'.mosdns-al-scroll { overflow-x: auto; }',
		'.mosdns-al-table { width: 100%; min-width: 1100px; border-collapse: collapse; table-layout: fixed; }',
		'.mosdns-al-table th, .mosdns-al-table td { padding: 0.5rem 0.65rem; border-bottom: 1px solid rgba(125,125,125,0.12); text-align: left; white-space: nowrap; font-family: inherit; overflow: hidden; text-overflow: ellipsis; }',
		'.mosdns-al-table th:nth-child(n+4), .mosdns-al-table td:nth-child(n+4) { text-align: center; }',
		'.mosdns-al-table th:nth-child(4), .mosdns-al-table td:nth-child(4), .mosdns-al-table th:nth-child(5), .mosdns-al-table td:nth-child(5) { text-align: center; padding-right: 1.5em; }',
		'.mosdns-al-table th { font-size: 0.78rem; opacity: 1; font-weight: 600; }',
		'.mosdns-al-table th.mosdns-al-sorted-column { opacity: 1; white-space: nowrap; position: relative; padding-right: 1.5em !important; }',
		'.mosdns-al-th-label { vertical-align: middle; }',
		'.mosdns-al-arrows { position: absolute; right: 0.55em; top: 50%; transform: translateY(-50%); display: inline-flex; flex-direction: column; align-items: center; gap: 0.18em; }',
		'.mosdns-al-arrow { width: 0; height: 0; border-left: 4px solid transparent; border-right: 4px solid transparent; cursor: pointer; opacity: 0.3; }',
		'.mosdns-al-arrow-asc { border-bottom: 5px solid currentColor; }',
		'.mosdns-al-arrow-desc { border-top: 5px solid currentColor; }',
		'.mosdns-al-arrow:hover { opacity: 0.75; }',
		'.mosdns-al-arrow.mosdns-al-arrow-on { opacity: 1; color: #337ab7; }',
		':root[data-darkmode="true"] { .mosdns-al-arrow.mosdns-al-arrow-on { color: #5bc0de; } }',
		'.mosdns-al-table td { font-size: 0.85rem; }',
		'.mosdns-al-table tbody tr:last-child td { border-bottom: none; }',
		'.mosdns-al-table tbody tr:hover { background: rgba(125,125,125,0.04); }',
		'.mosdns-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }',
		'.mosdns-badge { display: inline-block; padding: 0.15em 0.55em; font-size: 0.75rem; font-weight: 600; border-radius: 4px; line-height: 1.25; text-align: center; white-space: nowrap; box-sizing: border-box; }',
		'.badge-teal { background: rgba(16, 185, 129, 0.12); color: #059669; border: 1px solid rgba(16, 185, 129, 0.25); }',
		'.badge-warn { background: rgba(217, 119, 6, 0.12); color: #d97706; border: 1px solid rgba(217, 119, 6, 0.25); }',
		'.badge-neutral { background: rgba(107, 114, 128, 0.12); color: #4b5563; border: 1px solid rgba(107, 114, 128, 0.25); }',
		'.mosdns-al-empty { padding: 2rem 0; text-align: center; opacity: 0.5; font-size: 0.9rem; }',
		'.mosdns-pagination-bar { display: flex !important; justify-content: space-between !important; align-items: center !important; margin-top: 0.5rem !important; padding: 0.75rem 0.5rem 0.25rem 0.5rem !important; border-top: 1px solid var(--mosdns-separator) !important; flex-wrap: wrap !important; gap: 0.5rem !important; box-sizing: border-box !important; width: 100% !important; }',
		'.mosdns-pagination-bar::after, .mosdns-pagination-bar::before { display: none !important; content: none !important; }',
		'.mosdns-pagination-info { display: inline-flex !important; align-items: center !important; font-size: 0.85rem !important; opacity: 0.85 !important; }',
		'.mosdns-pagination-btns { display: flex !important; gap: 0.5rem !important; margin-left: auto !important; }',
		'.mosdns-page-input { height: 24px !important; line-height: 22px !important; text-align: center !important; font-size: 0.82rem !important; font-weight: 600 !important; padding: 0 4px !important; margin: 0 4px !important; border: 1px solid rgba(125,125,125,0.3) !important; border-radius: 4px !important; background: var(--mosdns-field) !important; color: var(--mosdns-text) !important; color-scheme: inherit; display: inline-block !important; vertical-align: middle !important; box-sizing: border-box !important; transition: all 0.2s ease !important; }',
		'.mosdns-page-input:focus { border-color: #3b82f6 !important; box-shadow: 0 0 0 2px rgba(59,130,246,0.25) !important; outline: none !important; }',
		'.mosdns-page-input::-webkit-outer-spin-button, .mosdns-page-input::-webkit-inner-spin-button { -webkit-appearance: none !important; margin: 0 !important; }',
		'.mosdns-page-input[type=number] { -moz-appearance: textfield !important; }',
		':root[data-darkmode="true"] {',
		'	.mosdns-pagination-bar { border-top-color: rgba(255,255,255,0.08) !important; }',
		'	.mosdns-page-input { border-color: var(--mosdns-border-strong) !important; }',
		'	.mosdns-al-table th, .mosdns-al-table td { border-bottom-color: rgba(255,255,255,0.08); }',
		'	.badge-teal { background: rgba(16,185,129,0.2); color: #34d399; border-color: rgba(16,185,129,0.35); }',
		'	.badge-warn { background: rgba(217,119,6,0.2); color: #fbbf24; border-color: rgba(217,119,6,0.35); }',
		'	.badge-neutral { background: rgba(156,163,175,0.2); color: #9ca3af; border-color: rgba(156,163,175,0.3); }',
		'	.mosdns-al-meta-item .meta-val.meta-green { color: #34d399; }',
		'	.mosdns-al-meta-item .meta-val.meta-orange { color: #fbbf24; }',
		'	.mosdns-al-meta-item .meta-val.meta-red { color: #f87171; }',
		'}'
	];
	const style = E('style', { id: 'mosdns-autolearn-styles' });
	style.textContent = css.join('\n');
	document.head.appendChild(style);
};

// unix 秒 → 本地可读时间；<=0 视为无值
const fmtTime = (sec) => {
	if (!sec || sec <= 0) return '-';
	const d = new Date(sec * 1000);
	if (isNaN(d.getTime())) return '-';
	const p = (n) => (n < 10 ? '0' + n : '' + n);
	return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
		' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
};

// 剩余秒数 → "X天 Y小时 Z分"；-1 表示 ttl<=0（永不过期）
const fmtRemain = (sec) => {
	if (sec == null || sec < 0) return { text: _('Never expires'), cls: 'badge-neutral', sort: -1 };
	if (sec === 0) return { text: _('Expired'), cls: 'badge-warn', sort: 0 };
	const days = Math.floor(sec / 86400);
	const hours = Math.floor((sec % 86400) / 3600);
	const mins = Math.floor((sec % 3600) / 60);
	let text;
	if (days > 0) text = days + _('d') + hours + _('h');
	else if (hours > 0) text = hours + _('h') + mins + _('min');
	else text = mins + _('min');
	// 少于 1 天视为即将过期
	const cls = sec < 86400 ? 'badge-warn' : 'badge-teal';
	return { text: text, cls: cls, sort: sec };
};

// 清空某个 query_set 的全部已学域名：二次确认后调用内核 /flush
// （清空内存集合并重写空规则文件），成功后强制刷新整页数据。
const clearPluginDomains = (tag) => {
	ui.showModal(_('Clear Learned Domains'), [
		E('p', {}, [
			_('Clear all domains learned by query_set'), ' ', E('code', {}, tag), _('?')
		]),
		E('p', { style: 'font-size:0.85rem;opacity:0.7;margin-top:0.5rem;' },
			_('This clears the in-memory set and rewrites the corresponding rule file. This cannot be undone.')),
		E('div', { class: 'right', style: 'margin-top:1rem;' }, [
			E('button', {
				class: 'btn cbi-button cbi-button-neutral',
				click: ui.hideModal
			}, _('Cancel')),
			' ',
			E('button', {
				class: 'btn cbi-button cbi-button-remove mosdns-al-confirm-btn',
				click: async () => {
					ui.hideModal();
					try {
						const res = await callQuerySetFlush(tag);
						if (res && res.success) {
							ui.addTimeLimitedNotification(null, E('p', _('Cleared domains of query_set %s: %d domains removed.').format(tag, res.removed || 0)), 5000, 'info');
							lastJson = '';
							await refresh();
						} else {
							ui.addTimeLimitedNotification(null, E('p', [_('Clear failed:'), (res && res.error) || _('Unknown error')]), 5000, 'error');
						}
					} catch (e) {
						ui.addTimeLimitedNotification(null, E('p', e.message), 5000, 'error');
					}
				}
			}, _('Confirm'))
		])
	]);
};

// 收集当前所有 query_set 的标题，供全量覆盖保存使用。
// 优先取本地标题表（含刚编辑、尚未写盘完成的值），其余回落到后端返回的 name。
const collectTitles = () => {
	const plugins = (lastData && lastData.plugins) || [];
	return plugins.map((pl) => ({
		tag: pl.tag,
		name: (pl.tag in localTitles) ? localTitles[pl.tag] : (pl.name || '')
	}));
};

// 编辑某个 query_set 的自定义显示标题：留空恢复默认 "Query set"。
const editPluginTitle = (p) => {
	const current = (p.tag in localTitles) ? localTitles[p.tag] : (p.name || '');
	const input = E('input', {
		type: 'text',
		class: 'cbi-input-text mosdns-al-title-input',
		maxlength: 128,
		value: current,
		style: 'width:100%;box-sizing:border-box;',
		placeholder: 'Query set'
	});
	ui.showModal(_('Edit Display Title'), [
		E('p', {}, [ _('Set a custom title for'), ' ', E('code', {}, p.tag), ' ', _('(leave blank for the default: Query set)') ]),
		input,
		E('div', { class: 'right', style: 'margin-top:1rem;' }, [
			E('button', {
				class: 'btn cbi-button cbi-button-neutral',
				click: ui.hideModal
			}, _('Cancel')),
			' ',
			E('button', {
				class: 'btn cbi-button cbi-button-apply mosdns-al-save-btn',
				click: () => {
					const name = String(input.value || '').trim();
					const oldName = current;
					ui.hideModal();
					// 乐观更新：立即本地改标题并重绘，标题瞬间生效
					localTitles[p.tag] = name;
					dom.content(nodeRoot, renderPage(lastData));
					// 写盘放到后台异步执行，失败则回滚到本地旧值并提示
					callAutolearnTitlesSave(collectTitles()).then((res) => {
						if (!res || !res.success) {
							localTitles[p.tag] = oldName;
							dom.content(nodeRoot, renderPage(lastData));
							ui.addTimeLimitedNotification(null, E('p', [ _('Save failed:'), (res && res.error) || _('Unknown error') ]), 5000, 'error');
						}
					}).catch((e) => {
						localTitles[p.tag] = oldName;
						dom.content(nodeRoot, renderPage(lastData));
						ui.addTimeLimitedNotification(null, E('p', e.message), 5000, 'error');
					});
				}
			}, _('Save'))
		])
	]);
};

const renderPlugin = (p) => {
	const st = p.status || {};
	// 活动数来自 /show.total（已过滤过期）；set 总数来自 /status.entries，
	// 两者之差就是仍留在内存中、尚未被惰性清扫的过期条目数。
	const activeTotal = p.error ? '-' : (p.total || 0);
	const setEntries = st.entries != null ? st.entries : (p.error ? '-' : (p.total || 0));
	const expiredPending = (typeof activeTotal === 'number' && typeof setEntries === 'number')
		? Math.max(0, setEntries - activeTotal) : '-';
	// 与表格「即将过期」徽章同阈值：剩余有效期少于 1 天。
	const expiringSoon = p.error ? '-' : (p.entries || []).filter((e) =>
		e.remaining_ttl >= 0 && e.remaining_ttl < 86400).length;

	const meta = [
		[_('Total Remembered Domains'), st.entries != null ? st.entries : (p.total || 0), _('Total domains in the in-memory set, including expired entries not yet purged')],
		[_('Memory Retention Period'), st.ttl != null ? (st.ttl > 0 ? st.ttl + 's' : _('Never expires')) : (p.ttl > 0 ? p.ttl + 's' : _('Never expires')), _('TTL of domain memory; 0 means never expires')],
		[_('Active Domains'), activeTotal, _('Total active (unexpired) domains returned by /show'), 'meta-green'],
		[_('Domains Expiring Soon'), expiringSoon, _('Number of active domains with less than 1 day remaining'), 'meta-orange'],
		[_('Expired Domains'), expiredPending, _('Number of expired domains still in memory awaiting lazy cleanup'), 'meta-red']
	];

	const metaGrid = E('div', { class: 'mosdns-al-meta' },
		meta.map(([label, value, title, color]) => E('div', {
			class: 'mosdns-al-meta-item', title: title || null
		}, [
			E('div', { class: 'meta-label' }, label),
			E('div', { class: 'meta-val' + (color ? ' ' + color : '') }, String(value))
		]))
	);

	// 表格渲染：按当前插件的搜索关键字 + 排序 + 页码生成表体与翻页条。
	// 单独成函数，搜索输入时只刷新这块区域，不重绘整个面板（输入框不丢焦点）。
	const renderTable = () => {
		if (p.error)
			return E('div', { class: 'mosdns-al-empty' }, [ _('API error:'), ' ', p.error ]);
		if (!p.entries || !p.entries.length)
			return E('div', { class: 'mosdns-al-empty' }, _('No data available'));

		const cur = getPluginSort(p.tag);
		const q = getPluginSearch(p.tag).trim().toLowerCase();
		const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
		const filtered = tokens.length
			? p.entries.filter((e) => {
				const d = String(e.domain || '').toLowerCase();
				return tokens.every((tk) => d.indexOf(tk) !== -1);
			})
			: p.entries;
		const allEntries = sortEntries(filtered, cur.key, cur.dir);
		const total = tokens.length ? allEntries.length : (p.total || allEntries.length);
		if (!allEntries.length)
			return E('div', { class: 'mosdns-al-empty' }, _('No matching domains'));
		// 按 10 条/页分页；页码按各插件独立保存，刷新/排序/搜索后自动收敛到有效范围
		const totalPages = Math.max(1, Math.ceil(allEntries.length / PAGE_SIZE));
		const page = Math.min(Math.max(getPluginPage(p.tag), 1), totalPages);
		pluginPage[p.tag] = page;
		const start = (page - 1) * PAGE_SIZE;
		const entries = allEntries.slice(start, start + PAGE_SIZE);
		const rows = entries.map((e) => {
			const remain = fmtRemain(e.remaining_ttl);
			return E('tr', {}, [
				E('td', { class: 'mosdns-mono', title: e.domain || '-' }, e.domain || '-'),
				E('td', { class: 'mosdns-mono' }, fmtTime(e.first)),
				E('td', { class: 'mosdns-mono' }, fmtTime(e.last)),
				E('td', { class: 'mosdns-mono' }, String(e.hits != null ? e.hits : 0)),
				E('td', { class: 'mosdns-mono' }, remain.text),
				E('td', {}, E('span', { class: 'mosdns-badge ' + remain.cls }, remain.text === _('Never expires') ? _('Active') : (remain.sort < 86400 && remain.sort >= 0 ? _('Expiring Soon') : (remain.sort < 0 ? _('No TTL') : _('Active')))))
			]);
		});
		return E('div', {}, [
			E('div', { class: 'mosdns-al-scroll' }, E('table', { class: 'mosdns-al-table' }, [
				E('colgroup', {}, [
					E('col', { style: 'width:33%' }),
					E('col', { style: 'width:16%' }),
					E('col', { style: 'width:16%' }),
					E('col', { style: 'width:10%' }),
					E('col', { style: 'width:14%' }),
					E('col', { style: 'width:11%' })
				]),
				E('thead', {}, E('tr', {}, SORT_COLUMNS.map(col =>
					col.sortable === false ? E('th', {}, col.label()) : sortableTh(p.tag, col)))),
				E('tbody', {}, rows)
			])),
			renderPager(p.tag, page, totalPages, total)
		]);
	};

	const tableWrap = E('div', {}, renderTable());

	// 文件路径行最右侧的域名搜索框：仅当该插件有可展示条目时出现。
	const hasEntries = !p.error && p.entries && p.entries.length;
	const fileLineChildren = [
		E('span', { class: 'mosdns-al-filepath' }, [ _('File:'), ' ', p.file || '-' ])
	];
	if (hasEntries) {
		const searchInput = E('input', {
			type: 'text',
			class: 'cbi-input-text mosdns-al-search',
			placeholder: _('Search domains...'),
			title: _('Search domains in this table (space-separated keywords)'),
			value: getPluginSearch(p.tag)
		});
		searchInput.addEventListener('input', () => {
			pluginSearch[p.tag] = searchInput.value;
			pluginPage[p.tag] = 1;
			dom.content(tableWrap, renderTable());
		});

		// 搜索框右侧的刷新图标按钮：点击清空搜索内容，恢复显示全部域名。
		const resetBtn = E('button', {
			type: 'button',
			class: 'mosdns-al-reset-btn',
			title: _('Clear search'),
			'aria-label': _('Clear search')
		});
		resetBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>';
		resetBtn.addEventListener('click', () => {
			searchInput.value = '';
			pluginSearch[p.tag] = '';
			pluginPage[p.tag] = 1;
			dom.content(tableWrap, renderTable());
			searchInput.focus();
		});

		fileLineChildren.push(E('div', { class: 'mosdns-al-search-wrap' }, [searchInput, resetBtn]));
	}
	const fileLine = E('div', { class: 'mosdns-al-fileline' }, fileLineChildren);

	const clearBtn = E('button', {
		class: 'btn cbi-button cbi-button-remove mosdns-al-clear-btn',
		style: 'margin-left:auto;',
		title: _('Clear all domains learned by this query_set'),
		click: () => clearPluginDomains(p.tag)
	}, _('Clear Learned Domains'));

	const titleBtn = E('button', {
		class: 'btn cbi-button mosdns-al-title-btn',
		title: _('Edit the display title of this query_set'),
		click: () => editPluginTitle(p)
	}, _('✎ Edit Title'));

	const title = (p.tag in localTitles) ? localTitles[p.tag] : (p.name || '');

	return E('div', { class: 'mosdns-autolearn-panel' }, [
		E('h3', {}, [
			E('span', {}, title || 'Query set'),
			E('span', { class: 'mosdns-badge badge-teal' }, p.tag),
			titleBtn,
			clearBtn
		]),
		metaGrid,
		fileLine,
		tableWrap
	]);
};

const renderPage = (data) => {
	const plugins = (data && data.plugins) || [];
	if (!plugins.length) {
		return E('div', { class: 'mosdns-al-empty' }, _('No query_set plugin found in config.'));
	}
	return E('div', {}, plugins.map(renderPlugin));
};

const refresh = async () => {
	try {
		// 后端只负责取数（固定取上限 500），排序由前端按各插件状态本地完成
		const res = await callQuerySetList(500, 'hits', 'desc');
		const json = JSON.stringify(res || {});
		if (json === lastJson) return;
		lastJson = json;
		lastData = res;
		dom.content(nodeRoot, renderPage(res));
	} catch (e) {
		dom.content(nodeRoot, E('div', { class: 'mosdns-al-empty' }, [ _('Load failed:'), ' ', e.message ]));
	}
};

return view.extend({
	// 首屏不再等待内核 HTTP 请求：load() 立即返回空，页面骨架先渲染，
	// 真实数据由 render() 末尾的 refresh() 异步填充，消除进页等待感。
	async load() {
		return {};
	},

	render() {
		injectStyles();
		lastJson = '';
		lastData = null;
		nodeRoot = E('div', { id: 'autolearn-root', style: 'margin-top:0.75rem;' },
			E('div', { class: 'mosdns-al-empty' }, _('Loading...')));

		// 自动轮询交由 LuCI 全局 Poll 队列（右上角「刷新 / 已暂停」）控制。
		poll.add(refresh);
		// 首屏立即异步拉一次数据（不阻塞页面渲染），随后交给 poll 定时刷新。
		refresh();

		return E('div', { class: 'cbi-map' }, [
			E('h2', { name: 'content', style: 'margin:0;' }, '%s - %s'.format(_('MosDNS'), _('Domain Learning'))),
			nodeRoot
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
