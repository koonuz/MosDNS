'use strict';

'require dom';
'require form';
'require fs';
'require request';
'require rpc';
'require ui';
'require view';
'require view.mosdns.common as common';

/*
 * MosDNS 规则页
 *
 * 多标签页文本文件编辑器: 每个标签对应 /etc/mosdns/rule/ 下的一个规则文件。
 * 与旧版的差别: 标签页不再硬编码, 而是由后端扫描规则目录得到文件清单,
 * 再按 UCI 里的「可见文件列表」决定哪些文件显示为本页的标签。
 * 这样新增/移除规则文件无需改前端代码, 用户可在页面顶部的显示管理区自行勾选。
 *
 * 交互模型: 去掉 LuCI 底部的「保存并应用/保存/重置」按钮栏(与订阅管理页一致),
 * 底部右侧只留一个「保存当前内容」按钮 —— 点击时定位当前激活的 Tab, 只读取并上传
 * 该 Tab 对应的单个规则文件, 即时提示结果, 不整页 reload。自动学习 Tab 只读。
 */
const callRuleFiles = rpc.declare({ object: 'luci.mosdns', method: 'rule_files', expect: { '': {} } });
const callRuleTabsSave = rpc.declare({
	object: 'luci.mosdns',
	method: 'rule_tabs_save',
	params: ['tabs'],
	expect: { '': {} }
});

// 已知规则文件的显示元数据(按文件名索引)。未在表中的文件用文件名 + 通用说明。
// title/desc 沿用历史 msgid, 保证中文界面与翻译条目一致。
const RULE_META = {
	'whitelist.txt': {
		title: 'White Lists',
		desc: _('Domains in this list are always resolved via local/domestic DNS. Supports full:, domain:, keyword:, regexp: and other rule formats;')
	},
	'greylist.txt': {
		title: 'Grey Lists',
		desc: _('Domains in this list are always resolved via remote/foreign DNS. Supports full:, domain:, keyword:, regexp: and other rule formats;')
	},
	'blocklist.txt': {
		title: 'Block Lists',
		desc: _('Domains in this list are blocked by DNS. Supports full:, domain:, keyword:, regexp: and other rule formats.')
	},
	'hosts.txt': {
		title: 'Hosts',
		desc: _('This list only supports domain first, IP second; multiple IPs per line and IPv6 are supported, e.g. dns.google 8.8.8.8 8.8.4.4 2001:4860:4860::8888')
	},
	'ptr_list.txt': {
		title: _('PTR List'),
		desc: _('This list contains PTR records (reverse DNS queries), typically .in-addr.arpa, .ip6.arpa, *.arpa. Supports full:, domain: and other rule formats')
	},
	'autolearn_direct.txt': {
		title: _('Auto-Learned (Direct Resolution)'),
		desc: _('Automatically maintained by MosDNS (query_set): domains resolved directly are recorded here by the core, each row showing "Domain / First Learned / Last Confirmed / Hit Count". This table is read-only to prevent formatted text from corrupting records. To set TTL, add ttl: <seconds> under the query_set args in config_custom.yaml (0 = never expires; requires a core with the TTL patch and a MosDNS restart); to set the write interval, add interval: <seconds> (default 300, range 30~86400; requires a core with the corresponding patch and a MosDNS restart); to clear, delete the corresponding .txt file and restart MosDNS.')
	},
	'autolearn_remote.txt': {
		title: _('Auto-Learned (Remote Resolution)'),
		desc: _('Automatically maintained by MosDNS (query_set): domains resolved remotely are recorded here by the core, each row showing "Domain / First Learned / Last Confirmed / Hit Count". This table is read-only to prevent formatted text from corrupting records. To set TTL, add ttl: <seconds> under the query_set args in config_custom.yaml (0 = never expires; requires a core with the TTL patch and a MosDNS restart); to set the write interval, add interval: <seconds> (default 300, range 30~86400; requires a core with the corresponding patch and a MosDNS restart); to clear, delete the corresponding .txt file and restart MosDNS.')
	},
	'ddnslist.txt': {
		title: 'DDNS Lists',
		desc: _('Domains in this list are suited to dynamic DNS resolution; supports full:, domain: and other rule formats. Caching results is not recommended.')
	},
	'redirect.txt': {
		title: 'Redirect',
		desc: _('Format: <domain> <IP / domain>, e.g. example.com 1.2.3.4 or example.com test.com. Supports full:, domain: and other rule formats')
	}
};

// 由后端扫描得到的规则文件清单(rule_files 返回), load 阶段填充。
// 后端已按保存的 rule_tab section 顺序排列(首次为默认 5 个), 前端直接按其顺序生成 tab。
let ruleFiles = [];

function sanitizeId(name) {
	return name.replace(/[^A-Za-z0-9]/g, '_');
}

// 把 v2 学习文件里的 unix 秒转成可读日期(浏览器本地时区)。
function formatLearnDate(ts) {
	var n = Number(ts);
	if (!n || !isFinite(n)) return '-';
	var d = new Date(n * 1000);
	if (isNaN(d.getTime())) return '-';
	var pad = function (x) { return x < 10 ? '0' + x : '' + x; };
	return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
		' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

// 整数加千位逗号分隔：5630 -> 5,630
function formatCount(n) {
	var s = String(n == null ? 0 : n);
	return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// 文件读写失败时统一提示。
function handleSaveError(e) {
	ui.addTimeLimitedNotification(null, E('p', _('Unable to save contents: %s').format(e.message)), 5000, 'error');
}

// 大文件写入通道: 用 LuCI 内置 cgi-upload 把浏览器内存中的文本直传后端。
// 不走 ubus file.write(~64KB 上限), 走 HTTP multipart 流式上传, 无尺寸限制
// (与内核上传同一通道, 18MB 内核已验证可用)。cgi-io 内部先写临时文件再原子替换目标,
// 目标路径写 /etc/mosdns/rule/<file>(ACL 已授权该目录 write)。
function uploadContent(path, content) {
	var fd = new FormData();
	fd.append('sessionid', L.env.sessionid);
	fd.append('filename', path);
	fd.append('filedata', new Blob([ content ], { type: 'text/plain' }), 'rule.txt');
	return request.post(L.env.cgi_base + '/cgi-upload', fd, { timeout: 0 }).then(function (res) {
		var reply = res.json();
		if (L.isObject(reply) && reply.failure)
			throw new Error(reply.message || _('Upload failed'));
		return true;
	});
}

// 规则说明统一用红色提示。
function red(text) {
	return '<font color="red">' + text + '</font>';
}

function ruleTitle(file) {
	var meta = RULE_META[file];
	return meta ? _(meta.title) : file;
}

// 由 query_set 插件生成的规则文件统一说明(由后端 f.learn 动态判定, 不再按文件名)。
const LEARN_FILE_DESC = _('Automatically maintained by the MosDNS plugin (query_set): each row shows "Domain / Domain Memory Time / Last Query Time / Query Count". This rule file is read-only.');

function ruleDesc(file, isLearn) {
	// query_set 生成的文件优先用统一说明, 覆盖 RULE_META 中的历史描述。
	if (isLearn)
		return red(_(LEARN_FILE_DESC));
	var meta = RULE_META[file];
	if (meta)
		return red(_(meta.desc));
	return red(_('This file is referenced by the MosDNS configuration and resides in /etc/mosdns/rule/. Check its usage in config_custom.yaml before editing; changes take effect automatically within seconds via rule hot reload.'));
}

// 弹出「规则文件显示管理」对话框: 表格化逐行配置显示开关/Tab 名称/顺序。
// 每次打开从当前 ruleFiles 快照初始化, 点「取消」不改变任何设置。
// 表格行顺序即 Tab 从左到右顺序; 支持鼠标拖放与上下图标两种方式调整。
// 样式表按需注入: 共享实现见 view/mosdns/common.js, 本页传入自己的 link id 与 CSS
function ensureThemeStyles() {
	common.ensureStyles('mosdns-rules-theme', L.resource('view/mosdns/rules.css'));
}

function showVisibilityDialog() {
	ensureThemeStyles();
	// 深拷贝一份工作数据, 所有编辑只作用于它, 取消即丢弃。
	var rows = ruleFiles.map(function (f) {
		return {
			name: f.name,
			tabName: f.tabName || defaultTabName(f.name),
			lines: f.lines,
			visible: !!f.visible
		};
	});

	function defaultTabName(file) {
		return file.replace(/\.txt$/, '');
	}

	// 初始快照: 记录打开弹窗时的顺序/显示/Tab 名称, 用于确认时判断是否真的改动过。
	var initialSnapshot = JSON.stringify(rows.map(function (r) {
		return [ r.name, (r.tabName && r.tabName.trim()) ? r.tabName.trim() : defaultTabName(r.name), !!r.visible ];
	}));

	var tbody = E('tbody');

	// 把 rows 渲染成表格行。每次顺序变动后整表重建, 保证 DOM 与 rows 一致。
	function renderRows() {
		while (tbody.firstChild)
			tbody.removeChild(tbody.firstChild);

		rows.forEach(function (r, idx) {
			// 第一列: 显示开关(iOS 风格滑动开关)
			var cb = E('input', { type: 'checkbox' });
			cb.checked = r.visible;
			cb.addEventListener('change', function () { r.visible = cb.checked; });
			var sw = E('div', { 'class': 'cbi-checkbox mosdns-native-checkbox' }, cb);

			// 第二列: 可编辑 Tab 名称, 留空时回退为去后缀文件名
			var nameInput = E('input', {
				type: 'text',
				'class': 'cbi-input-text',
				value: r.tabName || defaultTabName(r.name),
				style: 'width:100%;min-width:120px;box-sizing:border-box'
			});
			nameInput.addEventListener('input', function () { r.tabName = nameInput.value; });
			nameInput.addEventListener('blur', function () {
				if (!r.tabName || !r.tabName.trim())
					nameInput.value = defaultTabName(r.name);
			});

			// 上/下图标按钮
			var up = E('button', { 'class': 'rv-move-btn', type: 'button', title: _('Move Up') }, '▲');
			up.disabled = (idx === 0);
			up.addEventListener('click', function () { moveRow(idx, -1); });
			var down = E('button', { 'class': 'rv-move-btn', type: 'button', title: _('Move Down') }, '▼');
			down.disabled = (idx === rows.length - 1);
			down.addEventListener('click', function () { moveRow(idx, 1); });

			// 第一列: 拖动手柄。行本身默认不可拖，只有按住该按钮才临时开启拖动。
			var handle = E('button', { 'class': 'rv-drag-handle', type: 'button', title: _('Hold and drag to reorder') }, '⠿');
			handle.addEventListener('mousedown', function () { tr.draggable = true; });
			handle.addEventListener('mouseup', function () { tr.draggable = false; });

			var tr = E('tr', { 'data-idx': idx, 'class': 'rv-row' }, [
				E('td', { style: 'text-align:center' }, handle),
				E('td', { style: 'text-align:center' }, sw),
				E('td', {}, nameInput),
				E('td', { style: 'text-align:center' }, r.name),
				E('td', { style: 'text-align:center' }, formatCount(r.lines)),
				E('td', { style: 'text-align:center;white-space:nowrap' }, [ up, ' ', down ])
			]);

			// 拖放: 按住拖动手柄把行拖到另一行上即重排(HTML5 drag and drop)
			tr.addEventListener('dragstart', function (ev) {
				ev.dataTransfer.setData('text/plain', String(idx));
				ev.dataTransfer.effectAllowed = 'move';
				tr.classList.add('rv-dragging');
			});
			tr.addEventListener('dragend', function () {
				tr.draggable = false;
				tr.classList.remove('rv-dragging');
			});
			tr.addEventListener('dragover', function (ev) {
				ev.preventDefault();
				ev.dataTransfer.dropEffect = 'move';
			});
			tr.addEventListener('drop', function (ev) {
				ev.preventDefault();
				tr.draggable = false;
				var from = parseInt(ev.dataTransfer.getData('text/plain'), 10);
				if (isNaN(from) || from === idx)
					return;
				var moved = rows.splice(from, 1)[0];
				rows.splice(idx, 0, moved);
				renderRows();
			});

			tbody.appendChild(tr);
		});
	}

	// 上下图标按钮: 交换 rows 中相邻两项, 再整表重绘
	function moveRow(idx, delta) {
		var to = idx + delta;
		if (to < 0 || to >= rows.length)
			return;
		var tmp = rows[idx];
		rows[idx] = rows[to];
		rows[to] = tmp;
		renderRows();
	}

	var table = E('table', { 'class': 'rv-table' }, [
		E('thead', {}, E('tr', {}, [
			E('th', { style: 'text-align:center' }, _('Drag')),
			E('th', {}, _('Show')),
			E('th', {}, _('Tab Name')),
			E('th', { style: 'text-align:center' }, _('File Name')),
			E('th', { style: 'text-align:center' }, _('Rule Count')),
			E('th', { style: 'text-align:center' }, _('Sort'))
		])),
		tbody
	]);
	renderRows();

	var okBtn = E('button', {
		'class': 'btn cbi-button cbi-button-action',
		style: 'background:var(--mosdns-action-success) none !important;color:var(--mosdns-on-accent) !important;border-color:var(--mosdns-action-success) !important'
	}, _('Confirm'));
	okBtn.addEventListener('click', function () {
		// 收集当前 rows 顺序: 名称留空则用去后缀文件名, 与输入框显示一致。
		var tabs = rows.map(function (r) {
			return {
				name: r.name,
				tabName: (r.tabName && r.tabName.trim()) ? r.tabName.trim() : defaultTabName(r.name),
				visible: r.visible
			};
		});

		// 方案①: 与初始快照完全一致则什么都没改, 直接关弹窗, 不写盘不刷新。
		var currentSnapshot = JSON.stringify(rows.map(function (r) {
			return [ r.name, (r.tabName && r.tabName.trim()) ? r.tabName.trim() : defaultTabName(r.name), !!r.visible ];
		}));
		if (currentSnapshot === initialSnapshot) {
			ui.hideModal();
			return;
		}

		okBtn.disabled = true;
		return callRuleTabsSave(tabs).then(function (res) {
			okBtn.disabled = false;
			if (res && res.error) {
				ui.addTimeLimitedNotification(null, E('p', res.error), 5000, 'error');
				return;
			}
			ui.hideModal();
			// 方案②: 局部重建标签页, 不再 window.location.reload()
			return refreshRulesPage();
		}).catch(function (e) {
			okBtn.disabled = false;
			ui.addTimeLimitedNotification(null, E('p', e.message), 5000, 'error');
		});
	});
	var cancelBtn = E('button', {
		'class': 'btn cbi-button',
		'click': function () { ui.hideModal(); }
	}, _('Cancel'));

	ui.showModal(_('Rule File Display Management'), [
		E('style', {}, [
			'.modal.rv-dialog{max-width:1080px !important;background:var(--mosdns-card) !important;color:var(--mosdns-text) !important;color-scheme:inherit}',
			'.rv-dialog .cbi-section,.rv-dialog .cbi-section-descr{background:transparent !important;color:var(--mosdns-text) !important}',
			'.rv-dialog .cbi-input-text{background:var(--mosdns-field) !important;color:var(--mosdns-text) !important;border-color:var(--mosdns-border) !important}',
			'.rv-dialog .cbi-button:not(.cbi-button-action){background:var(--mosdns-field) !important;color:var(--mosdns-text) !important;border-color:var(--mosdns-border) !important}',
			'.rv-table{width:100%;border-collapse:collapse}',
			'.rv-table th,.rv-table td{padding:6px 10px;border-bottom:1px solid var(--mosdns-border);vertical-align:middle}',
			'.rv-table th{background:var(--mosdns-surface-2);font-weight:bold}',
			'.rv-row.rv-dragging{opacity:.4}',
			'.rv-drag-handle{border:1px solid var(--mosdns-border);background:var(--mosdns-field);color:var(--mosdns-text);border-radius:4px;padding:1px 8px;margin:0;cursor:grab;line-height:1.2;font-size:1rem;user-select:none}',
			'.rv-drag-handle:active{cursor:grabbing}',
			'.rv-move-btn{border:1px solid var(--mosdns-border);background:var(--mosdns-field);color:var(--mosdns-text);border-radius:4px;padding:1px 7px;margin:0 1px;cursor:pointer}',
			'.rv-move-btn:disabled{opacity:.35;cursor:default}',
		].join('\n')),
		E('div', { 'class': 'cbi-section' }, [
			E('div', { 'class': 'cbi-section-descr' },
				_('Select the rule files to display. You can customize tab names and reorder by dragging or using the up/down icons (order is left to right).')),
			E('div', { style: 'max-height:55vh;overflow:auto;margin:8px 0' }, table),
			E('div', { 'class': 'button-row', style: 'display:flex;justify-content:flex-end;gap:8px;margin-top:12px' }, [ cancelBtn, okBtn ])
		])
	], 'rv-dialog');
}

// 标题行右侧的入口按钮: 点击打开显示管理弹窗, 不再常驻占页面空间。
function buildVisibilityButton() {
	return E('button', {
		'class': 'cbi-button cbi-button-action mosdns-visibility-btn',
		style: 'padding:0 0.7rem;white-space:nowrap',
		'click': function () { showVisibilityDialog(); }
	}, _('Rule File Display Management'));
}

// 页面根容器引用, 供显示设置保存后局部重建使用(避免整页 reload)。
let pageRoot = null;
// Tab 名(rule.name) -> rule 的映射, 供「保存当前内容」按当前 pane 的 data-tab 定位文件。
let ruleByName = {};

// 按当前激活 Tab 决定底部保存栏显隐: query_set 生成的文件只读, 不显示保存按钮。
// LuCI 切 Tab 时在 pane 上派发 cbi-tab-active(不冒泡), 故在每个 pane 上挂监听。
// 每次都从稳定的 pageRoot 重新查询(显示管理保存后会局部重建, 旧的容器节点会失效)。
function updateSaveBar(ev) {
	if (!pageRoot)
		return;
	var saveBar = pageRoot.querySelector('.mosdns-save-bar');
	if (!saveBar)
		return;
	// 切 Tab 事件带 detail.tab, 直接据此取当前 Tab, 避免两 pane 同时标记 active 的时序问题。
	var tabName = (ev && ev.detail && ev.detail.tab) || null;
	if (!tabName) {
		var pane = pageRoot.querySelector('[data-tab][data-tab-active="true"][data-tab-title]');
		tabName = pane ? pane.getAttribute('data-tab') : null;
	}
	var rule = tabName ? ruleByName[tabName] : null;
	var writable = !!(rule && !rule.learnDates);
	saveBar.style.display = writable ? 'flex' : 'none';
	if (writable) {
		var activePane = pageRoot.querySelector('[data-tab][data-tab-active="true"][data-tab-title]') ||
			pageRoot.querySelector('[data-tab="' + tabName + '"][data-tab-title]');
		if (activePane) {
			var description = activePane.querySelector('.cbi-value-description');
			if (description) {
				// 保存按钮与红色说明同一行: 说明在左, 按钮在右, 窄屏时自动换行。
				description.style.display = 'flex';
				description.style.alignItems = 'center';
				description.style.justifyContent = 'space-between';
				description.style.flexWrap = 'wrap';
				description.style.gap = '8px 12px';
				if (saveBar.parentNode !== description)
					description.appendChild(saveBar);
			} else if (saveBar.parentNode !== activePane) {
				activePane.appendChild(saveBar);
			}
		}
	}
}

// 只保存当前激活标签对应的文件: 定位当前 pane, 取其 textarea 当前值,
// 与磁盘内容对比后走 CGI 直传, 即时提示, 不整页 reload、不影响其它标签。
function saveCurrentTab(btn) {
	var pane = pageRoot && pageRoot.querySelector('[data-tab][data-tab-active="true"][data-tab-title]');
	// 兜底: 万一 LuCI 尚未标记激活 pane, 取第一个含 textarea 的规则 pane。
	if (!pane && pageRoot) {
		var panes = pageRoot.querySelectorAll('[data-tab][data-tab-title]');
		for (var i = 0; i < panes.length; i++) {
			if (panes[i].querySelector('textarea')) { pane = panes[i]; break; }
		}
	}
	if (!pane) {
		ui.addTimeLimitedNotification(null, E('p', _('Current editing tab not found')), 5000, 'error');
		return;
	}
	var tabName = pane.getAttribute('data-tab');
	var rule = ruleByName[tabName];
	if (!rule) {
		ui.addTimeLimitedNotification(null, E('p', _('Corresponding rule file not found')), 5000, 'error');
		return;
	}
	if (rule.learnDates) {
		ui.addTimeLimitedNotification(null, E('p', _('Auto-learned tables are read-only and cannot be saved')), 5000, 'info');
		return;
	}
	var ta = pane.querySelector('textarea');
	if (!ta)
		return;

	var formvalue = ta.value;
	btn.disabled = true;
	return fs.read_direct(rule.file, 'text').then(function (disk) {
		disk = (disk == null) ? '' : String(disk).trim();
		if (disk === formvalue) {
			btn.disabled = false;
			ui.addTimeLimitedNotification(null, E('p', _('Content unchanged, nothing to save')), 3000, 'info');
			return;
		}
		var content = (formvalue && formvalue.trim())
			? formvalue.trim().replace(/\r\n/g, '\n') + '\n'
			: '';
		return uploadContent(rule.file, content).then(function () {
			btn.disabled = false;
			ui.addTimeLimitedNotification(null, E('p', _('Saved current content: %s').format(tabName)), 4000, 'info');
		});
	}).catch(function (e) {
		btn.disabled = false;
		handleSaveError(e);
	});
}

// 构建规则标签页内容(显示管理按钮 + form.Map)。render 与局部刷新共用。
function buildRulesPage() {
	ruleByName = {};
	var m = new form.Map(
		'mosdns',
		_('Rule Settings'),
		_('Use the management dialog to reorder, show, or hide rule files')
	);

	// 匿名 TypedSection: 借用 UCI section 容器, 实际编辑的是规则文件。
	var s = m.section(form.TypedSection, 'mosdns');
	s.anonymous = true;
	s.sortable = true;

	// 后端已按保存的规则行顺序排列; 这里按该顺序生成 tab, 仅过滤出可见项。
	var visibleFiles = ruleFiles.filter(function (f) { return !!f.visible; });

	visibleFiles.forEach(function (f) {
		var file = f.name;
		var rule = {
			name: 'rule_' + sanitizeId(file),
			// Tab 名称取用户在显示管理里自定义的值(未填则后端已回退为去后缀文件名)
			title: f.tabName || ruleTitle(file),
			file: '/etc/mosdns/rule/' + file,
			desc: ruleDesc(file, !!f.learn),
			// 只读标记来自后端: 该文件由 config_custom.yaml 里的 query_set 插件生成。
			// 不再靠文件名硬编码, 新增/改名 query_set 插件都能自动生效。
			learnDates: !!f.learn
		};
		ruleByName[rule.name] = rule;

		s.tab(rule.name, rule.title);

		var o = s.taboption(
			rule.name,
			form.TextValue,
			'_' + rule.name,
			null,
			rule.desc
		);
		o.rows = 25;

		// 读取: 走 cgi-download 直读(无 ubus ~128KB 上限), 大文件也能完整显示。
		// 文件不存在或不可读时显示空内容, 不让整页报错。
		// 自动学习 tab 把 v2 的 domain|first|last|hits 转成可读日期, 且只读。
		o.cfgvalue = function () {
			return fs.read_direct(rule.file, 'text').then(function (content) {
				// 与旧 fs.trimmed 语义一致: 去掉首尾空白后再交给 textarea / 对比。
				content = (content == null) ? '' : String(content).trim();
				if (!rule.learnDates || !content)
					return content;
				return content.split('\n').map(function (line) {
					var t = line.trim();
					if (!t || t.charAt(0) === '#')
						return line;
					var parts = t.split('|');
					if (parts.length !== 3 && parts.length !== 4)
						return line;
					var text = parts[0] + '  [' + _('First') + ' ' + formatLearnDate(parts[1]) +
						' / ' + _('Last') + ' ' + formatLearnDate(parts[2]);
					if (parts.length === 4)
						text += ' / ' + _('Hits') + ' ' + parts[3];
					return text + ']';
				}).join('\n');
			}).catch(function () {
				return '';
			});
		};

		if (rule.learnDates)
			o.readonly = true;

		// 保存: 内容没变化就不写盘; 有内容则统一 Unix 换行并以单个换行结尾。
		// 走 cgi-upload 直传(无 ubus ~64KB 上限), 落地由 cgi-io 临时文件+原子替换完成。
		o.write = function (section_id, formvalue) {
			if (rule.learnDates)
				return;
			return this.cfgvalue(section_id).then(function (value) {
				if (value === formvalue)
					return;

				var content = (formvalue && formvalue.trim())
					? formvalue.trim().replace(/\r\n/g, '\n') + '\n'
					: '';

				return uploadContent(rule.file, content).catch(handleSaveError);
			});
		};

		o.remove = function () {
			return uploadContent(rule.file, '').catch(handleSaveError);
		};
	});

	// 全部文件都隐藏时, 给一个说明 tab, 避免空的 TabSection 无内容可点。
	if (visibleFiles.length === 0) {
		s.tab('_none', _('No rule files to display'));
		var hint = s.taboption('_none', form.DummyValue, '_none_hint');
		hint.cfgvalue = function () {
			return _('Click the "Rule File Display Management" button to the right of the title and select the rule files to display.');
		};
	}

	// 保存栏放在当前规则编辑框的说明行内, 与红色说明同一行, 取代 LuCI 默认的页面保存栏。
	// 切换 Tab 时移入对应说明行; 窄屏自动换行。
	var saveBtn = E('button', {
		'class': 'cbi-button cbi-button-apply',
		style: 'background:var(--mosdns-action-success);border-color:var(--mosdns-action-success);color:var(--mosdns-on-accent)',
		'click': function (ev) { return saveCurrentTab(ev.target); }
	}, _('Save Current Content'));
	var saveBar = E('div', {
		'class': 'mosdns-save-bar',
		style: 'display:none;align-items:center;justify-content:flex-end;gap:8px;padding:0;margin-left:auto;flex-shrink:0'
	}, [
		E('span', { style: 'color:var(--mosdns-muted);font-size:12px' },
			_('Save only the content of the current editing tab')),
		saveBtn
	]);

	// 收紧规则说明与底部保存栏之间的空隙: LuCI 默认给 .cbi-value / .cbi-section /
	// .cbi-map 都留了下边距, 叠加后说明文字离保存按钮很远。仅在本页作用域内压缩。
	var tightStyle = E('style', {}, [
		'.mosdns-rules-page > .cbi-map{margin-bottom:0 !important}',
		'.mosdns-rules-page .cbi-value{margin-bottom:0 !important}',
		'.mosdns-rules-page fieldset{margin-bottom:0 !important}',
		'.mosdns-rules-page .cbi-section-node-tabbed{padding-bottom:0 !important}',
		'.mosdns-rules-page .cbi-value-description{margin-top:6px !important}',
		'.mosdns-visibility-btn { display:flex; align-items:center; justify-content:center; align-self:stretch; box-sizing:border-box; min-height:0 !important; background: var(--mosdns-action-danger) !important; color: var(--mosdns-on-accent) !important; border: 1px solid var(--mosdns-action-danger) !important; }',
		'.mosdns-visibility-btn:hover { background: var(--mosdns-action-danger-hover) !important; color: var(--mosdns-on-accent) !important; border-color: var(--mosdns-action-danger-hover) !important; }'
	].join('\n'));

	return m.render().then(function (node) {
		// 把「规则文件显示管理」按钮放到标题「自定义规则列表」这一行的最右侧。
		var title = node.querySelector('h2[name="content"]');
		if (title && title.parentNode) {
			title.style.margin = '0';
			var titleRow = E('div', {
				style: 'display:flex;align-items:center;justify-content:space-between;gap:0.75rem;flex-wrap:wrap;margin-bottom:0.35rem'
			});
			title.parentNode.insertBefore(titleRow, title);
			titleRow.appendChild(title);
			titleRow.appendChild(buildVisibilityButton());
		}
		var container = E('div', { 'class': 'mosdns-rules-page' }, [tightStyle, node, saveBar]);
		// 每个 pane 挂 cbi-tab-active 监听, 切换 Tab 时按该 Tab 是否只读显隐保存栏。
		var panes = node.querySelectorAll('[data-tab][data-tab-title]');
		for (var i = 0; i < panes.length; i++)
			panes[i].addEventListener('cbi-tab-active', updateSaveBar);
		// 初始: LuCI 在 requestAnimationFrame 里才标记激活 pane, 延迟一帧再定显隐。
		window.requestAnimationFrame(updateSaveBar);
		return container;
	});
}

// 显示设置保存成功后: 重新拉清单并局部重建标签页, 不重载整个浏览器页面。
// 重建会重新填充 ruleByName 并挂接新的「保存当前内容」按钮, 保存逻辑不受影响。
function refreshRulesPage() {
	return L.resolveDefault(callRuleFiles(), { files: [] }).then(function (res) {
		ruleFiles = (res && res.files) || [];
		return buildRulesPage();
	}).then(function (node) {
		if (pageRoot)
			dom.content(pageRoot, node);
	});
}

return view.extend({
	// 先向后端取规则目录清单(含可见性), 再交给 render 构建标签页。
	load: function () {
		return L.resolveDefault(callRuleFiles(), { files: [] }).then(function (res) {
			ruleFiles = (res && res.files) || [];
			return ruleFiles;
		});
	},

	render: function () {
		// 页面内的保存按钮/说明文字使用 theme.css 变量, 必须渲染前就加载样式。
		ensureThemeStyles();
		return buildRulesPage().then(function (node) {
			pageRoot = node;
			return node;
		});
	},

	// 与订阅管理页一致: 禁用 LuCI 底部默认的「保存并应用 / 保存 / 重置」按钮栏。
	// 保存由页面底部的「保存当前内容」按钮驱动, 只写当前编辑的文件。
	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
