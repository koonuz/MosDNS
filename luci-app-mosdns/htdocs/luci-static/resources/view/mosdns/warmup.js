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
 * 后端 RPC：luci.mosdns 的 warmup_config / warmup_preview / warmup_start /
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
const callWarmupPreview = rpc.declare({
	object: 'luci.mosdns', method: 'warmup_preview',
	params: ['days', 'min_count'], expect: { '': {} }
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
let nodePreview;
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

	let table = E('table', { 'class': 'table' }, [
		E('tr', {}, [E('td', { 'width': '35%' }, _('当前状态')), E('td', {}, running ? E('strong', phaseText) : phaseText)]),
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

function doPreview(daysInput, minInput) {
	nodePreview.innerHTML = _('计算中…');
	// input.value 是字符串，后端 args 声明为数字，必须转成 number 否则 rpcd 报 Invalid argument
	let days = Number(daysInput) || 3;
	let minCount = Number(minInput) || 0;
	return callWarmupPreview(days, minCount).then(function (res) {
		if (!res || !res.success) {
			nodePreview.textContent = (res && res.error) || _('预览失败');
			return;
		}
		let src = res.kernel_last_date ? _('内核 last_date') : _('查询日志回退（2000 条）');
		let txt = _('匹配到 %d 个域名（来源：%s，最近 %d 天，次数 >= %d）').format(res.total, src, res.days, res.min_count);
		let list = (res.preview || []).map(function (it) {
			return '%s  (%d)'.format(it.domain, it.count);
		});
		nodePreview.innerHTML = '';
		nodePreview.appendChild(E('p', { 'style': 'font-weight:500' }, txt));
		if (!res.kernel_last_date)
			nodePreview.appendChild(E('p', { 'class': 'cbi-value-help' },
				_('精确的最后查询时间需要内核 last_date 补丁；当前使用 2000 条查询日志估算。')));
		if (list.length)
			nodePreview.appendChild(E('pre', { 'style': 'white-space:pre-wrap;font-size:12px' }, list.join('\n')));
	}).catch(function (e) {
		nodePreview.textContent = _('预览失败：%s').format(e);
	});
}

return view.extend({
	load: function () {
		return Promise.all([
			L.resolveDefault(callWarmupConfig(), {}),
			L.resolveDefault(callWarmupStatus(), {})
		]);
	},

	render: function (data) {
		let cfg = (data[0] && data[0].config) || {
			enabled: false, days: 3, min_count: 5,
			start_datetime: '', interval_minutes: 1440, qps: 20
		};

		let enabledInput = E('input', { 'type': 'checkbox' });
		enabledInput.checked = !!cfg.enabled;
		let daysInput = E('input', { 'type': 'number', 'min': '1', 'value': String(cfg.days) });
		let minInput = E('input', { 'type': 'number', 'min': '0', 'value': String(cfg.min_count) });
		let startInput = E('input', { 'type': 'datetime-local', 'value': toLocalInput(cfg.start_datetime) });
		let intervalInput = E('input', { 'type': 'number', 'min': '1', 'value': String(cfg.interval_minutes) });
		let qpsInput = E('input', { 'type': 'number', 'min': '1', 'value': String(cfg.qps) });

		let section = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('预热设置')),
			// 勾选框行：主题 .cbi-value 是 baseline 对齐 + 标题 padding-top:6px，会让 14px 的勾选框偏高；
			// 本行改用垂直居中对齐，标签去掉 padding-top，使「启用缓存预热」与勾选框在同一水平线。
			E('div', { 'class': 'cbi-value', 'style': 'align-items:center' }, [
				E('label', { 'class': 'cbi-value-title', 'style': 'padding-top:0' }, _('启用缓存预热')),
				E('div', { 'class': 'cbi-value-field', 'style': 'display:flex;align-items:center' }, enabledInput)
			]),
			settingRow(_('域名最近活跃期（天）'),
				_('筛选最近多少天内查询过的有效活跃域名'), daysInput),
			settingRow(_('域名最少累计查询数'),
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
				let payload = {
					set: 1,
					enabled: !!enabledInput.checked,
					days: Number(daysInput.value) || 3,
					min_count: Number(minInput.value) || 0,
					start_datetime: normalizeDatetime(startInput.value),
					interval_minutes: Number(intervalInput.value) || 0,
					qps: Number(qpsInput.value) || 20
				};
				return callWarmupConfig(payload).then(function (res) {
					if (!res || !res.success)
						ui.addTimeLimitedNotification(null, E('p', _('保存失败：%s').format((res && res.error) || _('未知错误'))), 5000, 'error');
					else
						ui.addTimeLimitedNotification(null, E('p', _('设置已保存。')), 5000, 'success');
				});
			}
		}, _('保存设置'));

		let statusSection = E('div', { 'class': 'cbi-section' });
		nodeStatus = E('div');
		statusSection.appendChild(nodeStatus);

		let previewSection = E('div', { 'class': 'cbi-section' }, [E('h3', {}, _('活跃域名预览'))]);
		nodePreview = E('div', { 'class': 'cbi-value-help' }, _('点击预览，查看当前门槛命中哪些域名。'));
		previewSection.appendChild(nodePreview);
		previewSection.appendChild(E('button', {
			'class': 'btn', 'style': 'margin-top:8px',
			'click': function () { return doPreview(daysInput.value, minInput.value); }
		}, _('预览活跃域名')));

		renderStatus(data[1]);
		pollHandle = poll.add(refreshStatus, 3);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('缓存预热')),
			E('p', { 'class': 'cbi-value-help' },
				_('通过重新查询近期活跃的域名重建 DNS 缓存，支持手动执行与定时执行。')),
			section,
			E('div', { 'style': 'margin:10px 0' }, btnSave),
			statusSection,
			previewSection
		]);
	},

	// 显式关闭 LuCI 底部默认的「保存/应用/重置」按钮栏：本页手工构建、无 form.Map，
	// 默认按钮点了也不会生效（尤其「重置」无任何作用）。与其他页面保持一致。
	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
