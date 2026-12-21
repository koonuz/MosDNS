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

/* 构造一个表单行：左标签 + 右控件 + 说明 */
function settingRow(label, description, control) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, label),
		E('div', { 'class': 'cbi-value-field' }, [
			control,
			E('div', { 'class': 'cbi-value-help' }, description)
		])
	]);
}

/* ===== 状态区渲染 ===== */
function renderStatus(st) {
	let state = (st && st.state) ? st.state : (st || {});
	let running = !!state.running;

	let phase = state.phase || (running ? 'running' : 'idle');
	let phaseText = {
		init: _('Initializing'), flush: _('Flushing caches'),
		requery: _('Re-querying domains'), dump: _('Saving caches'),
		done: _('Finished'), error: _('Error'), idle: _('Idle'), running: _('Running')
	}[phase] || phase;

	let done = Number(state.done) || 0;
	let total = Number(state.total) || 0;
	let pct = total > 0 ? Math.min(100, Math.round(done * 100 / total)) : 0;
	let current = state.current || '';

	let table = E('table', { 'class': 'table' }, [
		E('tr', {}, [E('td', { 'width': '35%' }, _('Status')), E('td', {}, running ? E('strong', phaseText) : phaseText)]),
		E('tr', {}, [E('td', {}, _('Progress')), E('td', {}, total > 0 ? '%d / %d (%d%%)'.format(done, total, pct) : '-')]),
		E('tr', {}, [E('td', {}, _('Current domain')), E('td', {}, current || '-')]),
		E('tr', {}, [E('td', {}, _('Started')), E('td', {}, fmtTime(state.started))]),
		E('tr', {}, [E('td', {}, _('Finished')), E('td', {}, fmtTime(state.finished))])
	]);
	if (state.error)
		table.appendChild(E('tr', {}, [E('td', {}, _('Error')), E('td', { 'style': 'color:red' }, state.error)]));

	let bar = E('div', { 'class': 'progress', 'style': 'margin:6px 0 12px' },
		E('div', { 'class': 'progress-bar', 'style': 'width:%d%%'.format(pct) }, '%d%%'.format(pct)));

	let btnStart = E('button', { 'class': 'btn cbi-button-action', 'click': confirmAndStart }, _('Warm up now'));
	let actions = E('div', { 'style': 'margin-top:10px;display:flex;gap:8px' });
	actions.appendChild(btnStart);
	if (running)
		actions.appendChild(E('button', {
			'class': 'btn cbi-button-remove',
			'click': function () {
				return callWarmupCancel().then(refreshStatus);
			}
		}, _('Cancel')));

	nodeStatus.innerHTML = '';
	nodeStatus.appendChild(E('h3', {}, _('Run status')));
	nodeStatus.appendChild(table);
	nodeStatus.appendChild(bar);
	nodeStatus.appendChild(actions);
}

function refreshStatus() {
	return callWarmupStatus().then(function (res) {
		if (res && res.success) renderStatus(res);
	}).catch(function () {});
}

function confirmAndStart() {
	ui.showModal(_('Start cache warmup?'), [
		E('p', {}, _('This flushes all DNS caches and re-queries active domains to rebuild them. DNS resolution may be briefly slower during the run. Continue?')),
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
			E('button', {
				'class': 'btn cbi-button-action',
				'click': function () {
					ui.hideModal();
					callWarmupStart().then(function (res) {
						if (!res || !res.success)
							ui.addNotification(null, E('p', _('Failed to start: %s').format((res && res.error) || 'unknown')));
						else
							ui.addNotification(null, E('p', _('Warmup started: %d domains selected.').format(res.total || 0)), 'success');
						return refreshStatus();
					});
				}
			}, _('Start'))
		])
	]);
}

function doPreview(daysInput, minInput) {
	nodePreview.innerHTML = _('Calculating...');
	return callWarmupPreview(daysInput, minInput).then(function (res) {
		if (!res || !res.success) {
			nodePreview.textContent = (res && res.error) || _('Preview failed');
			return;
		}
		let src = res.kernel_last_date ? _('kernel last_date') : _('logs fallback (2000 records)');
		let txt = _('Matched %d domains (source: %s, last %d days, count >= %d)').format(res.total, src, res.days, res.min_count);
		let list = (res.preview || []).map(function (it) {
			return '%s  (%d)'.format(it.domain, it.count);
		});
		nodePreview.innerHTML = '';
		nodePreview.appendChild(E('p', { 'style': 'font-weight:500' }, txt));
		if (!res.kernel_last_date)
			nodePreview.appendChild(E('p', { 'class': 'cbi-value-help' },
				_('Precise last-query time needs the kernel last_date patch. Current estimate uses the 2000-entry query log.')));
		if (list.length)
			nodePreview.appendChild(E('pre', { 'style': 'white-space:pre-wrap;font-size:12px' }, list.join('\n')));
	}).catch(function (e) {
		nodePreview.textContent = _('Preview failed: %s').format(e);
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
			E('h3', {}, _('Warmup settings')),
			settingRow(_('Enable scheduled warmup'),
				_('Run warmup automatically on a fixed interval.'), enabledInput),
			settingRow(_('Active window (days)'),
				_('Only domains queried within the last N days are considered active.'), daysInput),
			settingRow(_('Minimum query count'),
				_('Only domains with at least this many total queries are included.'), minInput),
			settingRow(_('First run time'),
				_('Absolute start time. Scheduling uses this as the anchor.'), startInput),
			settingRow(_('Interval (minutes)'),
				_('Run every N minutes after the first run time. Must be greater than 0 when enabled.'), intervalInput),
			settingRow(_('Query rate (QPS)'),
				_('Domains to re-query per second. Lower is gentler on upstream DNS.'), qpsInput)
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
						ui.addNotification(null, E('p', _('Save failed: %s').format((res && res.error) || 'unknown')));
					else
						ui.addNotification(null, E('p', _('Settings saved.')), 'success');
				});
			}
		}, _('Save settings'));

		let statusSection = E('div', { 'class': 'cbi-section' });
		nodeStatus = E('div');
		statusSection.appendChild(nodeStatus);

		let previewSection = E('div', { 'class': 'cbi-section' }, [E('h3', {}, _('Active domain preview'))]);
		nodePreview = E('div', { 'class': 'cbi-value-help' }, _('Click preview to see which domains match the current threshold.'));
		previewSection.appendChild(nodePreview);
		previewSection.appendChild(E('button', {
			'class': 'btn', 'style': 'margin-top:8px',
			'click': function () { return doPreview(daysInput.value, minInput.value); }
		}, _('Preview active domains')));

		renderStatus(data[1]);
		pollHandle = poll.add(refreshStatus, 3);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Cache Warmup')),
			E('p', { 'class': 'cbi-value-help' },
				_('Rebuild the DNS cache by re-querying recently active domains. Supports manual and scheduled runs.')),
			section,
			E('div', { 'style': 'margin:10px 0' }, btnSave),
			statusSection,
			previewSection
		]);
	},

	handleSave: null,
	handleSaveApply: null
});
