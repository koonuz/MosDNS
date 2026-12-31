'use strict';
'require dom';
'require fs';
'require poll';
'require view';
'require rpc';
'require ui';

const callPrintLog = rpc.declare({
	object: 'luci.mosdns',
	method: 'print_log',
	expect: { '': {} }
});

const callCleanLog = rpc.declare({
	object: 'luci.mosdns',
	method: 'clean_log',
	expect: { '': {} }
});

let scrollPosition = 0;
let userScrolled = false;
let logTextarea;

const pad2 = (n) => (n < 10 ? '0' + n : '' + n);

// 内核在缺少 zoneinfo 的环境下日志时间戳是 UTC，这里按路由器当前时区偏移
// 转换成路由器本地时间显示（后端返回 tz_offset 秒 + log_utc 标记）。
function formatLogTimes(text, offsetSec) {
	if (!text || !offsetSec) return text;
	return text.replace(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/gm,
		function (all, Y, M, D, h, m, s) {
			const d = new Date(Date.UTC(+Y, +M - 1, +D, +h, +m, +s) + offsetSec * 1000);
			return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
				' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
		});
}

function pollLog() {
	return callPrintLog().then(res => {
		const raw = res.log || _('No log data.');
		logTextarea.value = res.log_utc
			? formatLogTimes(raw, res.tz_offset || 0)
			: raw;

		if (!userScrolled) {
			logTextarea.scrollTop = logTextarea.scrollHeight;
		} else {
			logTextarea.scrollTop = scrollPosition;
		}
	});
}

return view.extend({
	handleCleanLogs() {
		return callCleanLog().then(res => {
			if (res.success) {
				logTextarea.value = ''; // Clear textarea on success
			} else {
				ui.addTimeLimitedNotification(null, E('p', _('Failed to clean logs.') + (res.error ? ': ' + res.error : '')), 5000, 'error');
			}
		}).catch(e => ui.addTimeLimitedNotification(null, E('p', e.message), 5000, 'error'));
	},

	render() {
		logTextarea = E('textarea', {
			'class': 'cbi-input-textarea',
			'wrap': 'off',
			'readonly': 'readonly',
			'style': 'display:block;width:100%;box-sizing:border-box;height:535px;margin:0 0 10px;overflow-y:scroll;',
		});

		logTextarea.addEventListener('scroll', () => {
			userScrolled = true;
			scrollPosition = logTextarea.scrollTop;
		});

		const log_textarea_wrapper = E('div', { 'id': 'log_textarea' }, logTextarea);

		poll.add(pollLog);

		const clear_logs_button = E('input', { 'class': 'btn cbi-button cbi-button-remove', 'type': 'button', 'style': 'margin: 0 0 10px;', 'value': _('Clear logs') });
		clear_logs_button.addEventListener('click', this.handleCleanLogs.bind(this));

		return E([
			E('div', { 'class': 'cbi-map' }, [
				E('h2', { 'name': 'content' }, '%s - %s'.format(_('MosDNS'), _('Log Data'))),
				E('div', { 'class': 'cbi-section' }, [
					clear_logs_button,
					log_textarea_wrapper,
					E('div', { 'style': 'text-align:right' },
						E('small', {}, _('Refresh every %s seconds.').format(L.env.pollinterval))
					)
				])
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
