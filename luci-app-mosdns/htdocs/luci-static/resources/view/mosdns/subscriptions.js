// ============================================================================
// MosDNS LuCI 视图脚本 —— 对应菜单「Subscriptions」(规则订阅)
// 从 basic.js 的高级选项拆分而来, 独立管理规则订阅表格。
// 文件结构:
//   ① require 依赖   ② 后端 RPC 声明   ③ 辅助函数(确认弹窗/日志浮层/轮询)
//   ④ 编辑弹窗   ⑤ 规则面板(表格渲染/各操作)   ⑥ view.extend 入口
// 交互模型(v2, 无暂存):
//   所有操作在弹窗确认后即时调用后端 RPC 生效, 页面不再有底部「保存并应用/
//   保存/重置」区域。新增/编辑=保存规则; 单条/全部更新=下载+弹窗日志;
//   删除=确认后即时删除; 自动更新勾选=即时切换。
//   后端 rule_save/rule_delete 直接 save_rules() 提交 UCI, 无需 LuCI Map/apply。
// ============================================================================
'use strict';
'require form';
'require rpc';
'require ui';
'require view';
'require view.mosdns.common as common';
// ---------------- 后端 RPC 接口声明 ----------------
// object/method 对应 /usr/share/rpcd/ucode/luci.mosdns 中的同名方法
// 列出全部规则元数据 + 规则文件 mtime + mosdns 启动时间
const callRuleList = rpc.declare({ object: 'luci.mosdns', method: 'rule_list', expect: { '': {} } });
// 新增/更新一条规则(id 相同则覆盖)
const callRuleSave = rpc.declare({ object: 'luci.mosdns', method: 'rule_save', params: ['rule'], expect: { '': {} } });
// 删除一条规则, 同时删除对应的订阅文件
const callRuleDelete = rpc.declare({
	object: 'luci.mosdns',
	method: 'rule_delete',
	params: ['id'],
	expect: { '': {} }
});
// 触发规则下载; id 可为单条 id / 'all' / 逗号分隔的多个 id
const callRuleUpdate = rpc.declare({
	object: 'luci.mosdns',
	method: 'rule_update',
	params: ['id'],
	expect: { '': {} }
});
// 轮询后台更新日志(返回 log 文本与 running 标志)
const callRuleLog = rpc.declare({ object: 'luci.mosdns', method: 'rule_update_log', expect: { '': {} } });

// rule_list 拉取代次: 页面上有多条并行的 callRuleList(更新完成后的权威拉取、
// 操作后的刷新), rpcd 单线程下返回顺序不定。若旧拉取晚到, 会用旧快照覆盖
// lastRuleRes 和页面。故每次刷新/权威拉取递增代次, 过期结果一律丢弃。
let ruleFetchGen = 0;
// 上一次 rule_list RPC 的结果快照(后端权威状态); 渲染失败时保留旧快照继续展示。
let lastRuleRes = null;

// 规则类型代码 -> 中文显示名(domain/ip/ptr/hosts)
function ruleTypeName(t) {
	const m = { domain: _('Domain'), ip: 'IP', ptr: 'PTR', hosts: 'Hosts' };
	return m[t] || _('Other');
}
// Unix 秒 -> YYYY/MM/DD HH:MM 显示格式
function ruleTimeFmt(sec) {
	if (!sec) return '-';
	const d = new Date(sec * 1000);
	const p = n => (n < 10 ? '0' : '') + n;
	return (
		d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
	);
}
// 规则条数格式化: 规则文件不存在时显示 '-'
function ruleCountFmt(c, exists) {
	return exists ? (c || 0).toLocaleString() : '-';
}

// ---------------- 通用确认弹窗 ----------------
// 二次确认用瞬时 modal(点确认即关), 不与长驻日志浮层共用节点。
function ruleConfirmModal(title, msg, onConfirm, danger) {
	const body = E('div', { style: 'min-width:340px' }, [
		E('p', { style: 'line-height:1.6;margin:0' }, msg),
		E('div', { class: 'right', style: 'margin-top:16px' }, [
			E('button', { class: 'btn', click: () => ui.hideModal() }, _('Cancel')),
			' ',
			E('button', {
				// 删除等危险操作用红底白字(negative), 其余确认保持绿色(positive)
				class: 'btn important ' + (danger ? 'cbi-button-negative' : 'cbi-button-positive'),
				click: () => {
					ui.hideModal();
					onConfirm();
				}
			}, _('Confirm'))
		])
	]);
	ui.showModal(title, body);
}

// ---------------- 独立日志浮层 ----------------
// 不用 ui.showModal: 那是 LuCI 单例(#modal_overlay), 与 handleSaveApply/apply 的
// displayStatus 收尾定时器共用, 会被 ui.hideModal() 一起关掉(新增规则那条链踩过)。
// 这里自建浮层挂到 body、z-index 9999, 与表格重建和 LuCI modal 完全隔离。
// 返回供轮询写入的 <pre> 节点; 日志实时追加, 结束后保留, 用户点「关闭」收起。
// 样式表按需注入: 共享实现见 view/mosdns/common.js, 本页传入自己的 link id 与 CSS
function ensureThemeStyles() {
	common.ensureStyles('mosdns-subscriptions-theme', L.resource('view/mosdns/subscriptions.css'));
}

function ruleShowLogOverlay(title) {
	ensureThemeStyles();
	const old = document.getElementById('mosdns_rule_log_overlay');
	if (old) old.remove();
	const logPre = E('pre', {
		style:
			'background:var(--mosdns-terminal-bg);color:var(--mosdns-terminal-fg);padding:12px;border-radius:6px;font-size:12px;' +
			'min-width:min(560px,80vw);max-width:80vw;max-height:56vh;overflow:auto;margin:0;white-space:pre-wrap;line-height:1.6'
	}, _('Starting background update...'));
	const overlay = E('div', {
		id: 'mosdns_rule_log_overlay',
		style:
			'position:fixed;inset:0;z-index:9999;background:var(--mosdns-backdrop);display:flex;' +
			'align-items:center;justify-content:center;padding:20px'
	}, [
		E('div', {
			style:
				'background:var(--mosdns-card);color:var(--mosdns-text);border:1px solid var(--mosdns-border);border-radius:var(--mosdns-radius-md);' +
				'box-shadow:var(--mosdns-modal-shadow);padding:18px;max-width:640px;width:100%;box-sizing:border-box'
		}, [
			E('h3', { style: 'margin:0 0 12px' }, title),
			logPre,
			E('div', { class: 'right', style: 'margin-top:14px' }, [
				E('button', {
					class: 'btn cbi-button-positive important',
					click: () => overlay.remove()
				}, _('Close'))
			])
		])
	]);
	document.body.appendChild(overlay);
	return logPre;
}

// ---------------- 日志轮询 ----------------
// 轮询后端更新日志直到 running=false, 结束后把结果交给 doneCb。
// 注意: resolveDefault 会把 RPC 失败吞成 {}, 旧逻辑 !res.running 对 {} 成立,
// 会把查询失败误判成"更新已结束", 日志停在半途。只有明确 running===false 才算结束。
// logPre 来自独立浮层, 节点稳定(不受表格重建影响), 可一路写同一个节点。
function ruleMgrPollLog(logPre, doneCb, misses) {
	const failed = misses || 0;
	return L.resolveDefault(callRuleLog(), null).then(res => {
		if (!res || res.error || typeof res.running !== 'boolean') {
			// 连续失败 10 次(约 15s)才放弃, 避免后端永久异常时无限轮询
			if (failed >= 9) {
				ui.addTimeLimitedNotification(null, E('p', _('Failed to load the update log; please refresh the page')), 5000, 'error');
				doneCb(res || {});
				return;
			}
			window.setTimeout(() => ruleMgrPollLog(logPre, doneCb, failed + 1), 1500);
			return;
		}
		if (res.log != null) {
			logPre.textContent = res.log || _('(No output yet)');
			logPre.scrollTop = logPre.scrollHeight;
		}
		if (!res.running) doneCb(res);
		else window.setTimeout(() => ruleMgrPollLog(logPre, doneCb, 0), 1500);
	});
}

// ---------------- 编辑/新增弹窗 ----------------
// 点「确定」后即时保存: 直接 callRuleSave 写后端, 成功后由 onSaved(newRule, isNew, res)
// 回调做后续(刷新表格 / 新增时启动自动下载日志)。
function ruleMgrEditModal(rule, onSaved) {
	ensureThemeStyles();
	const isEdit = !!rule;
	const typeSel = E('select', { class: 'cbi-input-select' });
	[
		['domain', _('Domain')],
		['ip', 'IP']
	].forEach(t => {
		const op = E('option', { value: t[0] }, t[1]);
		if (rule && rule.type === t[0]) op.selected = true;
		typeSel.appendChild(op);
	});
	const urlIn = E('input', {
		type: 'text',
		class: 'cbi-input-text',
		value: rule ? rule.url : '',
		placeholder: 'https://..................'
	});
	const nameIn = E('input', {
		type: 'text',
		class: 'cbi-input-text',
		value: rule ? rule.file : '',
		placeholder: _('Custom file name; the .txt extension is added automatically')
	});
	// URL 变化且名称为空时, 自动填入 URL 路径中的原始文件名
	const urlBasename = u => {
		const path = String(u || '')
			.split('?')[0]
			.split('#')[0];
		return path.split('/').pop() || '';
	};
	urlIn.addEventListener('change', () => {
		if (!nameIn.value.trim()) {
			const base = urlBasename(urlIn.value.trim());
			if (base) nameIn.value = base;
		}
	});
	const timeIn = E('input', {
		type: 'text',
		class: 'cbi-input-text',
		value: String(rule ? rule.update_time || '00:00' : '00:00'),
		placeholder: _('Enter one time such as 00:00, or multiple times such as 00:00,12:00')
	});
	const autoCb = E('input', { type: 'checkbox' });
	autoCb.checked = rule ? !!rule.enabled : true;
	// 弹窗内容不在 form / cbi-section 上下文里, 主题的 .cbi-value 布局规则不命中;
	// 用独立作用域 CSS 显式定义行、标签、输入框、说明文字的间距, 不依赖主题。
	const MODAL_CSS = [
		'.mosdns-rule-form{box-sizing:border-box;min-width:380px;padding:6px 4px 2px}',
		'.mosdns-rule-form .mosdns-rf-row{display:flex;align-items:flex-start;gap:14px;margin:0 0 12px}',
		'.mosdns-rule-form .mosdns-rf-label{flex:0 0 118px;width:118px;box-sizing:border-box;text-align:right;padding-top:7px;font-weight:600;white-space:nowrap}',
		'.mosdns-rule-form .mosdns-rf-field{flex:1 1 auto;min-width:0;display:flex;flex-direction:column}',
		'.mosdns-rule-form .mosdns-rf-field input[type=text],.mosdns-rule-form .mosdns-rf-field input[type=number],.mosdns-rule-form .mosdns-rf-field select{width:100%;box-sizing:border-box;margin:0}',
		'.mosdns-rule-form .mosdns-rf-hint{color:var(--mosdns-muted);font-size:11px;line-height:1.4;margin-top:4px;white-space:normal}',
		'.mosdns-rule-form .mosdns-rf-check{display:flex;align-items:center;gap:8px;padding-top:5px;flex-wrap:wrap}',
		'.mosdns-rule-form .cbi-checkbox{flex:0 0 auto}',
		'.mosdns-rule-form .cbi-checkbox:before{display:none}',
		'.mosdns-rule-form .mosdns-rf-row-check{align-items:center}',
		'.mosdns-rule-form .mosdns-rf-row-check .mosdns-rf-label{padding-top:0}',
		'.mosdns-rule-form .mosdns-rf-row-check .mosdns-rf-check{padding-top:0}',
		'.mosdns-rule-form .mosdns-rf-row-check .mosdns-rf-hint{margin-top:0}',
		'.mosdns-rule-form .mosdns-rf-footer{margin-top:4px;padding-top:12px;border-top:1px solid var(--mosdns-border-strong);text-align:right}'
	].join('');
	const st = document.createElement('style');
	st.textContent = MODAL_CSS;
	const hint = t => E('small', { class: 'mosdns-rf-hint' }, _(t));
	const row = (label, input, desc) =>
		E('div', { class: 'mosdns-rf-row' }, [
			E('label', { class: 'mosdns-rf-label' }, _(label)),
			E('div', { class: 'mosdns-rf-field' }, desc ? [input, hint(desc)] : [input])
		]);
	const saveBtn = E('button', { class: 'btn cbi-button-positive important' }, _('Confirm'));
	const save = () => {
		const u = urlIn.value.trim();
		// URL 仅限 .txt 格式的规则文件; 存量规则的 URL 保持不变时豁免
		// (兼容早期 china_domain 的 accelerated-domains.china.conf 源)
		const urlChanged = !rule || rule.url !== u;
		if (urlChanged && !/^https?:\/\/[^\s]+\.txt(\?|#|$)/i.test(u)) {
			ui.addTimeLimitedNotification(null, E('p', _('The URL must point to a .txt rule file')), 5000, 'error');
			return;
		}
		// 名称留空 → 取 URL 原始文件名; 填了 → 自动补全 .txt 后缀
		const raw = nameIn.value.trim();
		let f = raw ? raw : urlBasename(u);
		if (!f) {
			ui.addTimeLimitedNotification(null, E('p', _('Could not determine the file name from the URL; please enter a name')), 5000, 'error');
			return;
		}
		if (!/\.txt$/i.test(f)) f = f + '.txt';
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.txt$/i.test(f)) {
			ui.addTimeLimitedNotification(
				null,
				E('p', _('The name (file name) may only contain letters, digits, . _ - and must end with .txt')),
				5000,
				'error'
			);
			return;
		}
		const ut = timeIn.value.trim();
		if (!/^([01]?\d|2[0-3]):[0-5]\d(, *([01]?\d|2[0-3]):[0-5]\d)*$/.test(ut)) {
			ui.addTimeLimitedNotification(null, E('p', _('Update time must be in HH:MM format; separate multiple times with commas')), 5000, 'error');
			return;
		}
		// 新增规则必须用唯一 id, 不能拿文件名当 id: 否则填入已有规则的同名文件时,
		// 后端按 id 匹配会命中旧规则、误判为"编辑"而覆盖掉它。编辑时保留原 id 不变。
		const newRule = {
			id: rule ? rule.id : ('rule_' + Date.now() + '_' + Math.floor(Math.random() * 100000)),
			file: f,
			name: f,
			type: typeSel.value,
			url: u,
			filter: rule ? rule.filter : '',
			enabled: autoCb.checked,
			update_time: ut,
			last_update: rule ? rule.last_update || 0 : 0
		};
		// 即时保存: 防连点, 禁用确定按钮直到 RPC 返回
		saveBtn.disabled = true;
		L.resolveDefault(callRuleSave(newRule), {})
			.then(res => {
				saveBtn.disabled = false;
				if (!res || res.error || res.success === false) {
					ui.addTimeLimitedNotification(null, E('p', (res && res.error) || _('Save failed')), 5000, 'error');
					return;
				}
				ui.hideModal();
				// 文件名已重命名: 物理文件已改名, 但 config_custom.yaml 里的路径引用是手写的,
				// 需要提示用户同步修改, 否则 mosdns 重启后加载不到新文件。
				if (res.renamed) {
					ui.addTimeLimitedNotification(
						null,
						E('p', _('Rule file renamed: %s → %s; update the reference in /etc/mosdns/config_custom.yaml and restart MosDNS for changes to take effect').format(res.renamed.from, res.renamed.to)),
						8000,
						'info'
					);
				}
				onSaved(newRule, !isEdit, res);
			})
			.catch(e => {
				saveBtn.disabled = false;
				ui.addTimeLimitedNotification(null, E('p', _('Save failed: %s').format(e.message)), 5000, 'error');
			});
	};
	saveBtn.addEventListener('click', save);
	// 新版 LuCI 的 ui.showModal(title, children, ...classes) 没有 buttons 参数,
	// 按钮必须作为 children 的一部分放进 div.right。
	const footer = E('div', { class: 'right mosdns-rf-footer' }, [
		E('button', { class: 'btn', click: () => ui.hideModal() }, _('Cancel')),
		' ',
		saveBtn
	]);
	const body = E('div', { class: 'mosdns-rule-form' }, [
		st,
		row(_('Type'), typeSel, _('Rule Type')),
		row('URL', urlIn, _('URL of the rule file to download; currently only .txt files are supported')),
		row(_('File Name'), nameIn, _('File name to save the downloaded rule as; leave blank to use the file name from the URL.')),
		row(_('Update Time (daily)'), timeIn, _('Automatically update in the background at the specified time(s) each day; separate multiple times with commas, e.g. 00:00,12:00')),
		E('div', { class: 'mosdns-rf-row mosdns-rf-row-check' }, [
			E('label', { class: 'mosdns-rf-label' }, _('Auto Update')),
			E('div', { class: 'mosdns-rf-field' }, [
				E('div', { class: 'mosdns-rf-check' }, [E('div', { class: 'cbi-checkbox' }, autoCb), hint(_('When checked and saved, rules are updated automatically at the times set above'))])
			])
		]),
		footer
	]);
	ui.showModal(isEdit ? _('Edit Rule') : _('Add Subscription Rule'), body);
}

// initialData: 由 view.load() 预取的首屏规则数据; 有则同步渲染(打开即显示),
// 无则异步拉取。后续刷新(各操作后)仍走异步 refresh。
function ruleManagerPanel(initialData) {
	const wrap = E('div', { id: 'mosdns_rule_mgr' });
	let updating = false;
	// 用给定数据同步渲染表格。lastRuleRes 在模块级维护, 每次成功拿到数据都刷新它,
	// 供渲染失败时缓存重绘兜底(有缓存不拿空数据清空表格)。
	const renderRules = res => {
		if (!res || !res.rules) {
			if (lastRuleRes) {
				renderRules(lastRuleRes);
				return;
			}
			ui.addTimeLimitedNotification(null, E('p', _('Failed to load rule list: backend did not respond')), 5000, 'error');
			return;
		}
		lastRuleRes = res;
		// 后端是权威来源: 只显示配置了 URL 的规则(无 URL 的手动维护项不进订阅表)。
		const backend = ((res && res.rules) || []).filter(r => r.url && String(r.url).trim() !== '');
		wrap.innerHTML = '';
		// 标题与描述随表格一起同步渲染, 保证页面一次成型。
		wrap.appendChild(E('h2', { name: 'content' }, _('Rule Subscriptions')));
		wrap.appendChild(
			E('div', { class: 'cbi-map-descr' }, _('Manage subscription rule files downloaded into /etc/mosdns/rule/.'))
		);
		wrap.appendChild(buildUI(backend, Number(res && res.mosdns_start) || 0));
	};
	// RPC 合并窗口: 连续操作触发多次刷新时合并, 避免 rpcd(单线程)被打爆。
	let refreshTimer = null;
	const refresh = () => {
		if (lastRuleRes) renderRules(lastRuleRes);
		if (refreshTimer) window.clearTimeout(refreshTimer);
		const gen = ruleFetchGen;
		refreshTimer = window.setTimeout(() => {
			refreshTimer = null;
			L.resolveDefault(callRuleList(), null)
				.then(res => {
					if (gen !== ruleFetchGen) return; // 期间有更新拉取, 本次结果过期
					if (res && res.rules) renderRules(res);
				})
				.catch(e => {
					if (gen !== ruleFetchGen) return;
					ui.addTimeLimitedNotification(null, E('p', _('Failed to load rule list: %s').format(e.message)), 5000, 'error');
				});
		}, 300);
	};
	// 操作后的权威刷新: 直接拉最新 rule_list, 带重试(最多 2 次)。
	const refreshAfterSave = attempt => {
		const n = attempt || 0;
		if (refreshTimer) {
			window.clearTimeout(refreshTimer);
			refreshTimer = null;
		}
		const gen = ++ruleFetchGen; // 作废此前所有在途拉取, 记录本次代次
		return L.resolveDefault(callRuleList(), null)
			.then(res => {
				if (gen !== ruleFetchGen) return;
				if (res && res.rules) {
					renderRules(res);
					return;
				}
				if (n < 2) {
					window.setTimeout(() => refreshAfterSave(n + 1), 600);
					return;
				}
				ui.addTimeLimitedNotification(null, E('p', _('Failed to load rule list: backend did not respond')), 5000, 'error');
			})
			.catch(e => {
				if (n < 2) {
					window.setTimeout(() => refreshAfterSave(n + 1), 600);
					return;
				}
				ui.addTimeLimitedNotification(null, E('p', _('Failed to load rule list: %s').format(e.message)), 5000, 'error');
			});
	};
	// 整表按钮锁定: 后台更新期间禁用所有行的操作按钮, 防止更新中改动规则造成混乱。
	const setRowButtonsLocked = lock => {
		wrap.querySelectorAll('tbody button').forEach(b => {
			b.disabled = lock;
			b.style.opacity = lock ? 0.45 : '';
		});
	};
	// 启动更新: 弹窗确认后调用(单条/全部/新增自动下载共用)。打开独立日志浮层,
	// 触发后台下载, 轮询日志写浮层, 完成后刷新表格(规则数/最后更新时间)。
	const startUpdate = (id, btn) => {
		if (updating) return;
		updating = true;
		if (btn) btn.disabled = true;
		setRowButtonsLocked(true);
		const logPre = ruleShowLogOverlay(_('Update Log'));
		L.resolveDefault(callRuleUpdate(id), {})
			.then(res => {
				if (!res || res.error || res.success === false) {
					updating = false;
					setRowButtonsLocked(false);
					logPre.textContent = (res && res.error) || _('Update request failed');
					ui.addTimeLimitedNotification(null, E('p', (res && res.error) || _('Update request failed')), 5000, 'error');
					return;
				}
				ui.addTimeLimitedNotification(
					null,
					E('p', _('Started background update of %d rules; progress is shown in the dialog').format(res.count || 0)),
					5000,
					'info'
				);
				logPre.textContent = '';
				ruleMgrPollLog(logPre, () => {
					updating = false;
					setRowButtonsLocked(false);
					refreshAfterSave();
				});
			})
			.catch(e => {
				updating = false;
				setRowButtonsLocked(false);
				logPre.textContent = _('Update failed: %s').format(e.message);
				ui.addTimeLimitedNotification(null, E('p', _('Update failed: %s').format(e.message)), 5000, 'error');
			});
	};
	const buildUI = (rules, mosdnsStart) => {
		const box = E('div', {});
		// bootstrap 主题的 padding 只作用于 .td/.th class; 原生 td/th 不匹配,
		// 这里补作用域 CSS 显式给单元格加间距并禁止折行。
		const st = document.createElement('style');
		st.textContent = [
			'.mosdns-rule-table th,.mosdns-rule-table td{padding:6px 10px;vertical-align:middle;white-space:nowrap}',
			'.mosdns-rule-table th{text-align:left;font-weight:600}',
			'.mosdns-rule-table td{border-top:1px solid var(--mosdns-separator)}',
			// 自动更新列：沿用 Carbon 原生胶囊开关（.cbi-checkbox>input），表格内居中且不留 8px 前导间隙
			'.mosdns-rule-table .cbi-checkbox{display:flex;justify-content:center;gap:0}',
			'.mosdns-rule-table .cbi-checkbox:before{display:none}',
			'.mosdns-rule-table .cbi-checkbox>input[type=checkbox]:disabled{opacity:.45;cursor:not-allowed}'
		].join('');
		box.appendChild(st);
		const head = E('div', { style: 'display:flex;gap:8px;margin-bottom:8px;align-items:center;flex-wrap:wrap' }, [
			E(
				'button',
				{
					class: 'cbi-button cbi-button-add',
					click: () =>
						ruleMgrEditModal(null, (newRule, isNew) => {
							// 新增规则确认后立即生效: 先刷新出该规则, 权威拉取落地后再启动下载,
							// 避免 rpcd 单线程下保存与下载争抢。日志走独立浮层, 不受表格重建影响。
							const p = refreshAfterSave();
							if (isNew && newRule.url)
								Promise.resolve(p).then(() => startUpdate(newRule.id, null));
						})
				},
				'+ ' + _('Add Subscription Rule')
			),
			E(
				'button',
				{
					class: 'cbi-button cbi-button-positive important',
					title: _('Update all rules with a download URL; checking "Auto Update" only controls the scheduled task'),
					click: ev => {
						if (updating) return;
						const btn = ev.target;
						ruleConfirmModal(
							_('Update All MosDNS Subscription Rules'),
							_('Confirming will immediately overwrite all subscription rule files. All rule operations will be locked during the update.'),
							() => startUpdate('all', btn)
						);
					}
				},
				_('Update All Rules')
			),
			E(
				'span',
				{ style: 'font-size:12px;color:var(--mosdns-muted)' },
				_('All actions take effect immediately after confirmation; deleting a rule also deletes its subscription file (even if still referenced in the MosDNS config; the reference line will not be modified)')
			)
		]);
		box.appendChild(head);
		const tbl = E('table', { class: 'table cbi-table mosdns-rule-table' });
		tbl.appendChild(
			E(
				'thead',
				{},
				E('tr', {}, [
					E('th', { style: 'text-align:center' }, _('Rule Status')),
					E('th', { style: 'text-align:center' }, _('Auto Update')),
					E('th', { style: 'text-align:center' }, _('Type')),
					E('th', { style: 'text-align:center' }, _('File Name')),
					E('th', {}, _('URL')),
					E('th', { style: 'text-align:center' }, _('Rule Count')),
					E('th', { style: 'text-align:center' }, _('Scheduled Update')),
					E('th', { style: 'text-align:center' }, _('Last Updated')),
					E('th', {})
				])
			)
		);
		const tbody = E('tbody', {});
		rules.forEach(r => {
			const tr = E('tr', { class: 'cbi-rowstyle' });
			const cb = E('input', { type: 'checkbox' });
			cb.checked = !!r.enabled;
			cb.disabled = !r.url;
			cb.addEventListener('change', () => {
				// 自动更新勾选: 即时保存, 失败才回滚。
				// 关键: 成功后绝不触发 refreshAfterSave(整表 innerHTML='')。浏览器已把
				// cb.checked 乐观更新到目标状态, 且 enabled 不影响其它任何列(规则状态列
				// 只看 mtime/mosdnsStart), 无需重建表格来"反映"它。若每次勾选都整表重建,
				// 连续勾选多行时先落盘那次拉到的 rule_list 快照还没包含后勾的行, 重建会把
				// 后勾的框显示回旧状态, 造成显示延时/不同步。
				const target = cb.checked;
				const saved = Object.assign({}, r, { enabled: target });
				cb.disabled = true;
				L.resolveDefault(callRuleSave(saved), {})
					.then(res => {
						cb.disabled = !r.url;
						if (!res || res.error || res.success === false) {
							cb.checked = !target;
							ui.addTimeLimitedNotification(null, E('p', (res && res.error) || _('Save failed')), 5000, 'error');
							return;
						}
						// 仅同步内存快照里该规则的 enabled, 避免后续兜底重绘(lastRuleRes)
						// 把刚勾选的状态显示回旧值; DOM 保持不动, 不打断连续勾选。
						if (lastRuleRes && lastRuleRes.rules) {
							const hit = lastRuleRes.rules.find(x => x.id === r.id);
							if (hit) hit.enabled = target;
						}
					})
					.catch(e => {
						cb.disabled = !r.url;
						cb.checked = !target;
						ui.addTimeLimitedNotification(null, E('p', _('Save failed: %s').format(e.message)), 5000, 'error');
					});
			});
			// 规则状态: 内核按文件 mtime 每 3 秒轮询并原子替换规则集快照, 无需重启。
			// 文件存在且 MosDNS 运行中即会自动热重载生效; 文件缺失或服务未运行则未生效。
			const fileReady = !!r.exists;
			const running = mosdnsStart > 0;
			const effective = fileReady && running;
			const statusTip = !running
				? _('MosDNS is not running')
				: !fileReady
					? _('Rule file does not exist')
					: _('Hot reload is enabled: changes to the rule file take effect automatically within a few seconds');
			tr.appendChild(
				E(
					'td',
					{ style: 'text-align:center' },
					E(
						'span',
						{
							style: 'color:' + (effective ? 'var(--mosdns-action-success)' : '#c8791a') + ';font-weight:600',
							title: statusTip
						},
						effective ? _('Effective') : _('Inactive')
					)
				)
			);
			// 自动更新列：与基本设置页「启用」同款 .cbi-checkbox 胶囊开关
			tr.appendChild(E('td', { style: 'text-align:center' }, E('div', { class: 'cbi-checkbox' }, cb)));
			tr.appendChild(E('td', { style: 'text-align:center' }, ruleTypeName(r.type)));
			tr.appendChild(E('td', { style: 'font-family:monospace;font-size:12px;text-align:center' }, r.file));
			const urlTd = E(
				'td',
				{ style: 'max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px' },
				r.url || '-'
			);
			urlTd.title = r.url || '';
			tr.appendChild(urlTd);
			tr.appendChild(E('td', { style: 'text-align:center' }, ruleCountFmt(r.count, r.exists)));
			tr.appendChild(E('td', { style: 'text-align:center' }, r.update_time || '04:30'));
			tr.appendChild(E('td', { style: 'text-align:center' }, ruleTimeFmt(r.mtime)));
			// 注意: E() 会把函数型 attrs 注册为同名事件(addEventListener)。
			// 不能给按钮的 click 属性直接赋值, 那只是覆盖原生 click() 方法, 点击不会触发。
			const updBtn = E(
				'button',
				{
					class: 'cbi-button cbi-button-apply',
					style: 'margin-right:4px;background:var(--mosdns-action-success);border-color:var(--mosdns-action-success);color:var(--mosdns-on-accent)',
					click: () => {
						if (updating) return;
						ruleConfirmModal(
							_('Update Subscription Rule'),
							_('Confirming will immediately update subscription rule "%s". On success the current rule file is overwritten; on failure it remains unchanged. All rule operations are locked during the update.').format(r.file),
							() => startUpdate(r.id, updBtn)
						);
					}
				},
				_('Update')
			);
			updBtn.disabled = !r.url || updating;
			const editBtn = E(
				'button',
				{
					class: 'cbi-button cbi-button-edit',
					style: 'margin-right:4px',
					click: () => {
						if (updating) return;
						ruleMgrEditModal(r, (newRule, isNew) => {
							const p = refreshAfterSave();
							// 编辑时订阅源(URL)发生变化: 保存后自动下载新内容覆盖, 与新增一致。
							// 文件名是否变化不影响判断——即使同时改名, 新 URL 的内容也要下载到新文件。
							// 等权威刷新落地再启动下载, 避免 rpcd 单线程下保存与下载争抢;
							// 新 URL 为空(改为手动维护)则不触发下载。
							if (!isNew && newRule.url && newRule.url !== r.url)
								Promise.resolve(p).then(() => startUpdate(newRule.id, null));
						});
					}
				},
				_('Edit')
			);
			editBtn.disabled = updating;
			const delBtn = E(
				'button',
				{
					class: 'cbi-button cbi-button-remove',
					title: _('Delete the record and its subscription file (even if still referenced by the MosDNS config; the reference line will not be modified); deletion takes effect immediately after confirmation'),
					click: () => {
						if (updating) return;
						ruleConfirmModal(
							_('Delete Subscription Rule'),
							_('Delete rule "%s" and its subscription file? This cannot be undone.').format(r.file),
							() => {
								delBtn.disabled = true;
								L.resolveDefault(callRuleDelete(r.id), {})
									.then(res => {
										delBtn.disabled = false;
										if (!res || res.error || res.success === false) {
											ui.addTimeLimitedNotification(null, E('p', (res && res.error) || _('Delete failed')), 5000, 'error');
											return;
										}
										refreshAfterSave();
									})
									.catch(e => {
										delBtn.disabled = false;
										ui.addTimeLimitedNotification(null, E('p', _('Delete failed: %s').format(e.message)), 5000, 'error');
									});
							},
							true // 删除是危险操作, 确认按钮用红底白字
						);
					}
				},
				_('Delete')
			);
			delBtn.disabled = updating;
			tr.appendChild(E('td', {}, [updBtn, editBtn, delBtn]));
			tbody.appendChild(tr);
		});
		tbl.appendChild(tbody);
		box.appendChild(tbl);
		return box;
	};
	// 首屏: 有 load() 预取数据就同步渲染(打开即显示), 否则兜底走异步拉取
	if (initialData && initialData.rules) renderRules(initialData);
	else refresh();
	return wrap;
}

return view.extend({
	// 关键: LuCI 的 view 基类自带 handleSave/handleSaveApply/handleReset 默认实现,
	// 框架(luci.js)只要检测到 view 上有这几个方法就会在页面底部渲染
	// 「保存并应用/保存/重置」按钮条。本页所有操作已改为弹窗确认后即时调 RPC,
	// 不需要这条按钮栏, 故显式置 null 覆盖继承来的默认方法, 让框架不渲染它。
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,
	// 加载阶段预取规则数据: LuCI 会等 load() 完成后才渲染, 页面打开即显示完整表格。
	load() {
		return L.resolveDefault(callRuleList(), {});
	},
	// 直接返回规则面板 DOM: 不再用 form.Map / DummyValue 挂载, 也就没有底部
	// 「保存并应用/保存/重置」区域。规则改动由各操作弹窗确认后即时调 RPC 生效,
	// 后端 rule_save/rule_delete 自己 save_rules() 提交 UCI, 不经过 LuCI apply。
	render(data) {
		// 表格内的按钮/状态文字使用 theme.css 变量, 必须渲染前就加载样式。
		ensureThemeStyles();
		return ruleManagerPanel(data);
	}
});
