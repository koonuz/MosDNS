/*
 * MosDNS 缓存预热页面（LuCI View）
 *
 * 功能：把「最近 N 天内被查询、且累计次数 >= M」的活跃域名找出来，
 *       清空各 cache 插件后逐个重查 A/AAAA 重建缓存，最后 dump 落盘。
 *
 * 调度：参照 atomdns 的「首次执行时间 + 间隔分钟」——
 *       start_datetime 未到时在该时刻首次执行，之后每 interval_minutes 分钟一次。
 *       由 cron 每分钟调用 luci.mosdns warmup_tick 判断到点。
 *
 * 数据源：优先用内核 stats_api top 的 last_date 字段（需打 9105 补丁并重编译内核）；
 *         未重编译时降级从 /api/v1/logs 推断每个域名最后查询时间（环形缓冲 2000 条）。
 *
 * 后端 RPC：luci.mosdns 的 warmup_config / warmup_start /
 *          warmup_status / warmup_cancel
 */
'use strict';
'require form';
'require poll';
'require rpc';
'require ui';
'require view';

/* ===== RPC 接口声明 ===== */
const callWarmupConfig = rpc.declare({
	object: 'luci.mosdns', method: 'warmup_config',
	params: { set: 0, enabled: false, days: 0, min_count: 0, start_datetime: '', interval_minutes: 0, qps: 0 },
	expect: { '': {} }
});
const callWarmupStart = rpc.declare({
	object: 'luci.mosdns', method: 'warmup_start', expect: { '': {} }
});
const callWarmupStatus = rpc.declare({
	object: 'luci.mosdns', method: 'warmup_status', expect: { '': {} }
});
const callWarmupCancel = rpc.declare({
	object: 'luci.mosdns', method: 'warmup_cancel', expect: { '': {} }
});

/* ===== DOM 节点引用 ===== */
let nodeStatus;
let pollHandle;

/* datetime-local 值(2026-12-21T03:00) -> busybox date 可解析的 'YYYY-MM-DD HH:MM:SS' */
function normalizeDatetime(v) {
	if (!v) return '';
	let s = String(v).replace('T', ' ');
	if (s.length === 16) s += ':00';
	return s;
}
/* 'YYYY-MM-DD HH:MM:SS' -> datetime-local 值 */
function toLocalInput(v) {
	if (!v) return '';
	let s = String(v).replace('T', ' ');
	return s.length >= 16 ? s.substring(0, 16) : s;
}

function fmtTime(sec) {
	sec = Number(sec) || 0;
	if (!sec) return '-';
	return new Date(sec * 1000).toLocaleString();
}

/* 预热参数必须是正整数：空、0、负数、小数一律拒绝，避免静默回退或生成非法调度 */
function readPositiveInt(input, label) {
	let v = String(input.value == null ? '' : input.value).trim();
	if (!/^[1-9][0-9]*$/.test(v))
		throw new Error(_('%s must be an integer greater than 0').format(label));
	return Number(v);
}

/* 构造一个表单行：左标签 + 右控件 + 说明（无说明时不生成 help 节点，避免空的 help 间距造成标签与控件错位） */
function settingRow(label, description, control) {
	let field = [control];
	if (description)
		field.push(E('div', { 'class': 'cbi-value-description' }, description));
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, label),
		E('div', { 'class': 'cbi-value-field' }, field)
	]);
}

/* ===== 状态区渲染 ===== */
function renderStatus(st) {
	let state = (st && st.state) ? st.state : (st || {});
	let running = !!state.running;

	let phase = state.phase || (running ? 'running' : 'idle');
	// 非运行态（含刚完成）统一显示「空闲」，只有出错才提示「错误」；
	// 完成/开始时间另行显示，所以这里不再强调「已完成」。
	let phaseText = (!running && phase !== 'error')
		? _('Idle')
		: ({
			init: _('Initializing'), flush: _('Clearing cache'),
			requery: _('Re-querying domains'), dump: _('Saving cache'),
			error: _('Error'), idle: _('Idle'), running: _('Running')
		}[phase] || phase);

	let done = Number(state.done) || 0;
	let total = Number(state.total) || 0;
	let pct = total > 0 ? Math.min(100, Math.round(done * 100 / total)) : 0;

	// 最近完成时间取 finished（done 阶段写入），耗时 = finished - started；运行中 finished=0 显示 '-'
	let finished = Number(state.finished) || 0;
	let started = Number(state.started) || 0;
	let lastDoneText = '-';
	if (finished > 0) {
		let elapsed = finished > started ? (finished - started) : 0;
		lastDoneText = '%s（%s）'.format(fmtTime(finished), _('Took %d seconds').format(elapsed));
	}

	let statusBadgeClass = 'badge-teal';
	if (phase === 'error')
		statusBadgeClass = 'badge-danger';
	else if (running)
		statusBadgeClass = 'badge-primary';

	let table = E('table', { 'class': 'table mosdns-warmup-status-table' }, [
		E('tr', {}, [E('td', { 'width': '35%' }, _('Current Status')), E('td', {}, E('span', { 'class': 'mosdns-badge ' + statusBadgeClass }, phaseText))]),
		E('tr', {}, [E('td', {}, _('Progress')), E('td', {}, total > 0 ? '%d / %d (%d%%)'.format(done, total, pct) : '-')]),
		E('tr', {}, [E('td', {}, _('Last Completed')), E('td', {}, lastDoneText)]),
		E('tr', {}, [E('td', {}, _('Next Run Time')), E('td', {}, fmtTime(state.next_run))])
	]);
	if (state.error)
		table.appendChild(E('tr', {}, [E('td', {}, _('Error')), E('td', { 'style': 'color:red' }, state.error)]));

	let btnStart = E('button', { 'class': 'btn cbi-button-action', 'click': confirmAndStart }, _('Prewarm Now'));
	let actions = E('div', { 'style': 'margin:10px 0 10px;display:flex;gap:8px' });
	actions.appendChild(btnStart);
	if (running)
		actions.appendChild(E('button', {
			'class': 'btn cbi-button-remove',
			'click': function () {
				return callWarmupCancel().then(refreshStatus);
			}
		}, _('Cancel')));

	nodeStatus.innerHTML = '';
	nodeStatus.appendChild(table);
	nodeStatus.appendChild(actions);
}

function refreshStatus() {
	return callWarmupStatus().then(function (res) {
		if (res && res.success) renderStatus(res);
	}).catch(function () {});
}

function confirmAndStart() {
	ui.showModal(_('Prewarming cache'), [
		E('p', {}, _('This clears all DNS caches and re-queries eligible active domains to rebuild the cache. DNS resolution may be briefly slower during the operation. Click "Confirm" to start prewarming now.')),
		E('div', { 'class': 'right', 'style': 'margin-top:16px' }, [
			E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
			' ',
			E('button', {
				'class': 'btn cbi-button-positive important',
				'click': function () {
					ui.hideModal();
					callWarmupStart().then(function (res) {
						if (!res || !res.success)
							ui.addTimeLimitedNotification(null, E('p', _('Failed to start: %s').format((res && res.error) || _('Unknown error'))), 5000, 'error');
						else
							ui.addTimeLimitedNotification(null, E('p', _('Prewarm started: %d domains selected.').format(res.total || 0)), 5000, 'success');
						return refreshStatus();
					});
				}
			}, _('Confirm'))
		])
	]);
}

return view.extend({
	load: function () {
		return Promise.all([
			L.resolveDefault(callWarmupConfig(), {}),
			L.resolveDefault(callWarmupStatus(), {})
		]);
	},

	render: function (data) {
		if (!document.getElementById('mosdns-warmup-theme')) {
			document.head.appendChild(E('link', {
				id: 'mosdns-warmup-theme',
				rel: 'stylesheet',
				href: L.resource('view/mosdns/warmup.css')
			}));
		}
		if (!document.getElementById('mosdns-warmup-styles')) {
			document.head.appendChild(E('style', { id: 'mosdns-warmup-styles' }, [
				// Carbon 通过 .cbi-section-node 原生规则提供卡片外观; Bootstrap 等主题没有该卡片样式,
				// 需要插件自行补上内容框, 否则模块会直接铺在页面背景上。
				'.mosdns-warmup-card { background: var(--mosdns-card); border: 1px solid var(--mosdns-border); border-radius: var(--mosdns-radius-md); box-shadow: var(--mosdns-shadow); padding: 14px 20px; margin-bottom: 1.5rem; }',
				// Carbon 保持原生的卡片圆角与内边距, 不引入额外边框, 避免改变已有外观。
				'.cb-main .mosdns-warmup-card { border: 0; border-radius: var(--cb-radius, 18px); padding: 4px 20px; }',
				'.mosdns-warmup-card .table { margin-bottom: 0; }',
				'@media (min-width: 1025px) {',
				'	.mosdns-warmup-card .cbi-value-field .cbi-checkbox::before { display: none; }',
				'	.mosdns-warmup-card .cbi-value-field .cbi-checkbox { gap: 0; }',
				'	.mosdns-warmup-toggle-row { align-items: center; }',
				'	.mosdns-warmup-toggle-row > .cbi-value-field { display: flex; align-items: center; }',
				'}',
				'.mosdns-warmup-card .table tr:first-child td { border-top: 0; }',
				'.mosdns-warmup-card .table td:first-child { padding-left: 0; }',
				'.mosdns-warmup-status-table td:first-child { font-weight: 600; }',
				'.mosdns-warmup-card .cbi-value-description { color: var(--mosdns-muted); font-size: 11px; line-height: 1.4; margin-top: 4px; white-space: normal; }',
				'.mosdns-badge { display: inline-block; padding: 0.15em 0.55em; font-size: 0.75rem; font-weight: 600; border-radius: 4px; line-height: 1.25; text-align: center; white-space: nowrap; box-sizing: border-box; }',
				'.badge-teal { background: rgba(16, 185, 129, 0.12); color: #059669; border: 1px solid rgba(16, 185, 129, 0.25); }',
				'.badge-primary { background: rgba(59, 130, 246, 0.12); color: #2563eb; border: 1px solid rgba(59, 130, 246, 0.25); }',
				'.badge-danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; border: 1px solid rgba(239, 68, 68, 0.25); }',
				':root[data-darkmode="true"] {',
				'	.badge-teal { background: rgba(16, 185, 129, 0.2); color: #34d399; border-color: rgba(16, 185, 129, 0.35); }',
				'	.badge-primary { background: rgba(59, 130, 246, 0.2); color: #60a5fa; border-color: rgba(59, 130, 246, 0.35); }',
				'	.badge-danger { background: rgba(239, 68, 68, 0.2); color: #f87171; border-color: rgba(239, 68, 68, 0.35); }',
				'}'
			].join('\n')));
		}

		let cfg = (data[0] && data[0].config) || {
			enabled: false, days: 3, min_count: 5,
			start_datetime: '', interval_minutes: 1440, qps: 20
		};

		let enabledInput = E('input', { 'type': 'checkbox' });
		enabledInput.checked = !!cfg.enabled;
		// 与基本设置页「插件配置 → 启用」(form.Flag) 同款原生结构：.cbi-checkbox 包住 checkbox，
		// Carbon 主题据此渲染为 42×24 胶囊开关（.cbi-checkbox>input[type=checkbox]）。
		let enabledSwitch = E('div', { 'class': 'cbi-checkbox' }, enabledInput);
		let daysInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.days) });
		let minInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.min_count) });
		let startInput = E('input', { 'type': 'datetime-local', 'value': toLocalInput(cfg.start_datetime) });
		let intervalInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.interval_minutes) });
		let qpsInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.qps) });

		// 卡片内只放表单行与保存按钮；标题按原生格式放在卡片外(.cbi-section>h3)
		let configCard = E('div', { 'class': 'cbi-section-node mosdns-warmup-card' }, [
			// 勾选框行：结构/样式与基本设置页「启用」行完全一致（原生 .cbi-value 对齐，不再自定义对齐）
			E('div', { 'class': 'cbi-value mosdns-warmup-toggle-row' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Scheduled Cache Prewarm')),
				E('div', { 'class': 'cbi-value-field' }, enabledSwitch)
			]),
			settingRow(_('Domain Activity Period (days)'),
				_('Filter active domains queried within the last N days'), daysInput),
			settingRow(_('Minimum Cumulative Queries'),
				_('Filter domains with at least this many cumulative queries'), minInput),
			settingRow(_('First Prewarm Time'),
				_('Absolute start time used as the baseline for subsequent interval prewarm tasks'), startInput),
			settingRow(_('Cache Prewarm Interval (minutes)'),
				_('Must be greater than 0 when enabled; after the first run, the cache is prewarmed every N minutes'), intervalInput),
			settingRow(_('Domain Query Rate (QPS)'),
				_('Number of domains re-queried per second; an excessively high QPS may trigger upstream DNS rate limiting'), qpsInput)
		]);

		let btnSave = E('button', {
			'class': 'btn cbi-button-save',
			'click': function () {
				let payload;
				try {
					payload = {
						set: 1,
						enabled: !!enabledInput.checked,
						days: readPositiveInt(daysInput, _('Domain Activity Period (days)')),
						min_count: readPositiveInt(minInput, _('Minimum Cumulative Queries')),
						start_datetime: normalizeDatetime(startInput.value),
						interval_minutes: readPositiveInt(intervalInput, _('Cache Prewarm Interval (minutes)')),
						qps: readPositiveInt(qpsInput, _('Domain Query Rate (QPS)'))
					};
				} catch (err) {
					ui.addTimeLimitedNotification(null, E('p', err.message), 5000, 'error');
					return;
				}
				return callWarmupConfig(payload).then(function (res) {
					if (!res || !res.success)
						ui.addTimeLimitedNotification(null, E('p', _('Save failed: %s').format((res && res.error) || _('Unknown error'))), 5000, 'error');
					else
						ui.addTimeLimitedNotification(null, E('p', _('Settings saved.')), 5000, 'success');
				});
			}
		}, _('Save Settings'));
		configCard.appendChild(E('div', { 'style': 'margin:10px 0 10px' }, btnSave));

		const section = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Prewarm Settings')),
			configCard
		]);

		nodeStatus = E('div', { 'class': 'cbi-section-node mosdns-warmup-card' });
		const statusSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Running Status')),
			nodeStatus
		]);

		renderStatus(data[1]);
		pollHandle = poll.add(refreshStatus, 3);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Cache Prewarm')),
			E('p', { 'class': 'cbi-value-description' },
				_('Rebuild the DNS cache by re-querying recently active domains; supports manual and scheduled runs.')),
			statusSection,
			section
		]);
	},

	// 显式关闭 LuCI 底部默认的「保存/应用/重置」按钮栏：本页手工构建、无 form.Map，
	// 默认按钮点了也不会生效（尤其「重置」无任何作用）。与其他页面保持一致。
	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
