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
		throw new Error(_('%s 必须为大于 0 的整数').format(label));
	return Number(v);
}

/* 构造一个表单行：左标签 + 右控件 + 说明（无说明时不生成 help 节点，避免空的 help 间距造成标签与控件错位） */
function settingRow(label, description, control) {
	let field = [control];
	if (description)
		field.push(E('div', { 'class': 'cbi-value-help' }, description));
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
		? _('空闲')
		: ({
			init: _('初始化中'), flush: _('正在清空缓存'),
			requery: _('正在重新查询域名'), dump: _('正在保存缓存'),
			error: _('错误'), idle: _('空闲'), running: _('运行中')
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
		lastDoneText = '%s（%s）'.format(fmtTime(finished), _('本次耗时 %d 秒').format(elapsed));
	}

	let statusBadgeClass = 'badge-teal';
	if (phase === 'error')
		statusBadgeClass = 'badge-danger';
	else if (running)
		statusBadgeClass = 'badge-primary';

	let table = E('table', { 'class': 'table' }, [
		E('tr', {}, [E('td', { 'width': '35%' }, _('当前状态')), E('td', {}, E('span', { 'class': 'mosdns-badge ' + statusBadgeClass }, phaseText))]),
		E('tr', {}, [E('td', {}, _('进度')), E('td', {}, total > 0 ? '%d / %d (%d%%)'.format(done, total, pct) : '-')]),
		E('tr', {}, [E('td', {}, _('最近完成时间')), E('td', {}, lastDoneText)]),
		E('tr', {}, [E('td', {}, _('下次运行时间')), E('td', {}, fmtTime(state.next_run))])
	]);
	if (state.error)
		table.appendChild(E('tr', {}, [E('td', {}, _('错误')), E('td', { 'style': 'color:red' }, state.error)]));

	let btnStart = E('button', { 'class': 'btn cbi-button-action', 'click': confirmAndStart }, _('立即预热'));
	let actions = E('div', { 'style': 'margin-top:10px;display:flex;gap:8px' });
	actions.appendChild(btnStart);
	if (running)
		actions.appendChild(E('button', {
			'class': 'btn cbi-button-remove',
			'click': function () {
				return callWarmupCancel().then(refreshStatus);
			}
		}, _('取消')));

	nodeStatus.innerHTML = '';
	nodeStatus.appendChild(E('h3', {}, _('运行状态')));
	nodeStatus.appendChild(table);
	nodeStatus.appendChild(actions);
}

function refreshStatus() {
	return callWarmupStatus().then(function (res) {
		if (res && res.success) renderStatus(res);
	}).catch(function () {});
}

function confirmAndStart() {
	ui.showModal(_('开始预热缓存'), [
		E('p', {}, _('此操作会清空所有 DNS 缓存，并重新查询符合条件的活跃域名以重建缓存。执行期间 DNS 解析可能短暂变慢。点击「确认」将立即执行缓存预热操作。')),
		E('div', { 'class': 'right', 'style': 'margin-top:16px' }, [
			E('button', { 'class': 'btn', 'click': ui.hideModal }, _('取消')),
			' ',
			E('button', {
				'class': 'btn cbi-button-positive important',
				'click': function () {
					ui.hideModal();
					callWarmupStart().then(function (res) {
						if (!res || !res.success)
							ui.addTimeLimitedNotification(null, E('p', _('启动失败：%s').format((res && res.error) || _('未知错误'))), 5000, 'error');
						else
							ui.addTimeLimitedNotification(null, E('p', _('预热已启动：选中 %d 个域名。').format(res.total || 0)), 5000, 'success');
						return refreshStatus();
					});
				}
			}, _('确认'))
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
		if (!document.getElementById('mosdns-warmup-styles')) {
			document.head.appendChild(E('style', { id: 'mosdns-warmup-styles' }, [
				'.mosdns-warmup-card { background: var(--cbi-section-bg, transparent); border: 1px solid rgba(125,125,125,0.25); border-radius: 8px; padding: 1rem 1.2rem 1.1rem; margin-bottom: 1.5rem; box-shadow: 0 2px 6px rgba(0,0,0,0.03); }',
				'.mosdns-warmup-card h3 { margin: 0 0 14px; padding: 0; font-size: 17px; font-weight: 600; color: var(--cb-text); text-transform: none; letter-spacing: normal; }',
				'.mosdns-warmup-card .table { margin-bottom: 0; border-top: 1px solid var(--cb-sep); }',
				'.mosdns-warmup-card .table td:first-child { padding-left: 0; }',
				'.mosdns-warmup-card > .cbi-value:first-of-type { padding-top: 11px; }',
				'.mosdns-warmup-card .cbi-value-help { color: #888; font-size: 11px; line-height: 1.4; margin-top: 4px; white-space: normal; }',
				'.mosdns-badge { display: inline-block; padding: 0.15em 0.55em; font-size: 0.75rem; font-weight: 600; border-radius: 4px; line-height: 1.25; text-align: center; white-space: nowrap; box-sizing: border-box; }',
				'.badge-teal { background: rgba(16, 185, 129, 0.12); color: #059669; border: 1px solid rgba(16, 185, 129, 0.25); }',
				'.badge-primary { background: rgba(59, 130, 246, 0.12); color: #2563eb; border: 1px solid rgba(59, 130, 246, 0.25); }',
				'.badge-danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; border: 1px solid rgba(239, 68, 68, 0.25); }',
				'@media (prefers-color-scheme: dark) {',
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
		let daysInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.days) });
		let minInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.min_count) });
		let startInput = E('input', { 'type': 'datetime-local', 'value': toLocalInput(cfg.start_datetime) });
		let intervalInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.interval_minutes) });
		let qpsInput = E('input', { 'type': 'number', 'min': '1', 'step': '1', 'value': String(cfg.qps) });

		let section = E('div', { 'class': 'cbi-section mosdns-warmup-card' }, [
			E('h3', {}, _('预热设置')),
			// 勾选框行：主题 .cbi-value 是 baseline 对齐 + 标题 padding-top:6px，会让 14px 的勾选框偏高；
			// 本行改用垂直居中对齐，标签去掉 padding-top，使「定时缓存预热」与勾选框在同一水平线。
			E('div', { 'class': 'cbi-value', 'style': 'align-items:center' }, [
				E('label', { 'class': 'cbi-value-title', 'style': 'padding-top:0' }, _('定时缓存预热')),
				E('div', { 'class': 'cbi-value-field', 'style': 'display:flex;align-items:center' }, enabledInput)
			]),
			settingRow(_('域名最近活跃期（天）'),
				_('筛选最近多少天内查询过的有效活跃域名'), daysInput),
			settingRow(_('域名至少累计查询数'),
				_('筛选大于等于此累计查询数值的域名'), minInput),
			settingRow(_('首次预热执行时间'),
				_('绝对起始时间，后续间隔预热任务以此为基准'), startInput),
			settingRow(_('缓存预热间隔（分钟）'),
				_('启用时必须大于 0，首次执行后每 N 分钟预热一次缓存'), intervalInput),
			settingRow(_('域名查询速率（QPS）'),
				_('每秒重新进行查询的域名数，瞬时 QPS 过高可能会触发上游 DNS 限流'), qpsInput)
		]);

		let btnSave = E('button', {
			'class': 'btn cbi-button-save',
			'click': function () {
				let payload;
				try {
					payload = {
						set: 1,
						enabled: !!enabledInput.checked,
						days: readPositiveInt(daysInput, _('域名最近活跃期（天）')),
						min_count: readPositiveInt(minInput, _('域名至少累计查询数')),
						start_datetime: normalizeDatetime(startInput.value),
						interval_minutes: readPositiveInt(intervalInput, _('缓存预热间隔（分钟）')),
						qps: readPositiveInt(qpsInput, _('域名查询速率（QPS）'))
					};
				} catch (err) {
					ui.addTimeLimitedNotification(null, E('p', err.message), 5000, 'error');
					return;
				}
				return callWarmupConfig(payload).then(function (res) {
					if (!res || !res.success)
						ui.addTimeLimitedNotification(null, E('p', _('保存失败：%s').format((res && res.error) || _('未知错误'))), 5000, 'error');
					else
						ui.addTimeLimitedNotification(null, E('p', _('设置已保存。')), 5000, 'success');
				});
			}
		}, _('保存设置'));
		section.appendChild(E('div', { 'style': 'margin:10px 0 0' }, btnSave));

		let statusSection = E('div', { 'class': 'cbi-section mosdns-warmup-card' });
		nodeStatus = E('div');
		statusSection.appendChild(nodeStatus);

		renderStatus(data[1]);
		pollHandle = poll.add(refreshStatus, 3);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('缓存预热')),
			E('p', { 'class': 'cbi-value-help' },
				_('通过重新查询近期活跃的域名重建 DNS 缓存，支持手动执行与定时执行。')),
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
