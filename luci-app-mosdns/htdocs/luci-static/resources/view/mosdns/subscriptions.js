// ============================================================================
// MosDNS LuCI 视图脚本 —— 对应菜单「Subscriptions」(规则订阅)
// 从 basic.js 的高级选项拆分而来, 独立管理规则订阅表格。
// 文件结构:
//   ① require 依赖   ② 后端 RPC 声明   ③ 暂存逻辑 / 编辑弹窗 / 表格渲染
//   ④ view.extend(保存语义 + 表格挂载)
// 重要约定: 规则改动先存内存 rulePending, 只有点「保存并应用」才提交到后端 UCI;
// 「保存」只退出编辑聚焦态并重建表格, 不提交暂存; 刷新页面即丢弃未保存暂存。
// ============================================================================
'use strict';
'require form';
'require rpc';
'require ui';
'require view';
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
// 更新日志快照: refresh() 会整表重建(含 <pre id=mosdns_rule_log>), 若不保存文本,
// 更新完成那次 refresh 会把刚拿到的最终日志一起冲掉, 用户只看到中间两行。
let ruleLogText = '';
// 更新完成后自动收起日志: 保留数秒让用户读到最终结果, 随后清空快照并隐藏日志区,
// 页面回到干净状态, 不必手动刷新。ruleLogGen 为日志代次, 每次新更新 +1,
// 旧定时器发现代次已变就放弃收起, 避免把新一轮正在跑的日志误关掉。
let ruleLogHideTimer = null;
let ruleLogGen = 0;
const RULE_LOG_HIDE_DELAY = 6000;

// 规则类型代码 -> 中文显示名(domain/ip/ptr/hosts)
function ruleTypeName(t) {
	const m = { domain: '域名', ip: 'IP', ptr: 'PTR', hosts: 'Hosts' };
	return m[t] || '其他';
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
// 未保存的暂存变更: { id: { op:'save'|'del', rule:完整规则对象 } }
// 覆盖勾选框/编辑/新增/删除四类操作, 只有点页面底部"保存并应用"时
// form.parse()->flush 才真正写入后端。
// 仅存于内存: 刷新页面即丢弃未保存的暂存(回到已保存状态), 与 LuCI
// 其他页面"未保存修改刷新即重置"的行为一致; 点「重置」同样清空。
let rulePending = {};
// 编辑/新增确认后的「聚焦行」: 该行隐藏更新按钮(只留编辑/撤销), 其他行整行蒙灰不可操作。
// 与 rulePending 同为文件级(暂存函数 ruleStageSave 在闭包外, 需共享此变量)。
let editFocusId = null;
// 规则表格刷新钩子: LuCI 基类 handleSave 只写 UCI、不重渲染 DOM,
// 清除编辑聚焦态后必须主动重建表格, 否则蒙层/隐藏按钮会残留在旧 DOM 上。
let ruleMgrRefresh = null;
// 「提交完成即重绘」钩子: ruleFlushPending 把暂存写盘并乐观同步 lastRuleRes 后
// 立刻调用, 只做同步重绘(当前 lastRuleRes + rulePending), 不发任何 RPC。
// 必须独立于 ruleMgrRefresh —— 后者挂在基类 handleSave 的 .then() 里, 要等
// map.save() 走完 UCI/RPC(单线程 rpcd 下刚处理完 N 个 callRuleSave+commit, 约 1 秒)
// 才重绘, 这段空窗页面停留在上一次的旧 DOM, 表现为"保存并应用后先闪旧列表、
// 约 1 秒后才跳到新列表"。此前多次修复都在改快照同步/代次校验, 没触及这个延迟点。
// 由面板注入; 首屏渲染前 lastRuleRes 可能为 null, 此时跳过(权威拉取随后会渲染)。
let ruleMgrRenderNow = null;
// 新增规则保存后的自动下载钩子: 由表格面板注入, 复用更新流程的日志轮询与完成刷新
let ruleMgrAutoUpdate = null;
// 新增规则保存后待自动下载的 id: 由 ruleFlushPending 记录, 待 handleSaveApply 整条链
// (UCI 保存 + apply + refreshAfterSave 重建表格)全部结束后再触发。否则轮询握住的 logPre
// 会被随后的 renderRules(wrap.innerHTML='') 销毁, 且多个 UCI/RPC 争抢单线程 rpcd 会
// 让日志轮询连续超时提前放弃 —— 表现为日志停在"下载 xxx..."、规则数/时间不刷新。
let pendingAutoDownloadIds = null;
// rule_list 拉取代次: 页面上有多条并行的 callRuleList(refresh 的 300ms 尾随、
// 保存后的 refreshAfterSave、新增自动下载完成回调), rpcd 单线程下返回顺序不定。
// 若删除前发出的旧拉取晚到, 会用"两条都在"的旧快照覆盖 lastRuleRes 和页面,
// 表现为保存删除后先闪旧状态再闪新状态。故每次保存/权威拉取递增代次,
// 旧的 in-flight RPC 返回时若代次已变就丢弃其结果。
// 必须在模块级: ruleFlushPending(闭包外)与面板内的 refresh/refreshAfterSave 都要访问。
let ruleFetchGen = 0;
// 上一次 rule_list RPC 的结果快照(后端权威状态, 不含 rulePending 暂存叠加):
// renderRules 用它 + rulePending 实时合并重绘, 消除等 RPC 往返的空窗。
// 必须在模块级: ruleFlushPending(闭包外)提交成功后要乐观同步它。否则删除
// 提交后紧接着的 refresh() 会用旧快照重绘, 闪出"刚删掉的规则还在"。
// 只缓存带 rules 字段的有效响应, RPC 失败时保留旧快照继续展示。
let lastRuleRes = null;
// 暂存项数量, 用于表格顶部「有 N 项未保存的更改」提示
function rulePendingCount() {
	return Object.keys(rulePending).length;
}
// 勾选变更: 暂存为一次整条规则 save(含目标 enabled); 勾回后端原值且暂存内容
// 与后端一致时撤销暂存, 避免来回拨动勾选留下无效待提交项
function ruleSetPending(id, rule, enabled) {
	const p = rulePending[id];
	if (!!rule.enabled === !!enabled) {
		const same =
			!p ||
			(p.op === 'save' &&
				['name', 'type', 'file', 'url', 'filter'].every(k => String(p.rule[k] || '') === String(rule[k] || '')) &&
				String(p.rule.update_time || '') === String(rule.update_time || ''));
		if (same) {
			delete rulePending[id];
			ruleUpdatePendingHint();
			return;
		}
	}
	rulePending[id] = { op: 'save', rule: Object.assign({}, rule, { enabled: !!enabled }) };
	ruleUpdatePendingHint();
}
// 编辑/新增弹窗: "确定"只把整条规则写入暂存区; 若改名(旧 id != 新 id),
// 旧记录在后端仍存在(rule_save 按 id upsert), 同时暂存删除旧 id
function ruleStageSave(rule, oldId, isNew) {
	if (oldId && oldId !== rule.id && !(rulePending[oldId] && rulePending[oldId].op === 'del'))
		rulePending[oldId] = { op: 'del', rule: { id: oldId } };
	rulePending[rule.id] = { op: 'save', rule: rule, isNew: !!isNew };
	editFocusId = rule.id; // 进入编辑聚焦态
	ruleUpdatePendingHint();
}
// 删除: 只标记待删除, 点"保存并应用"才真正移除记录
function ruleStageDelete(id) {
	rulePending[id] = { op: 'del', rule: { id: id } };
	ruleUpdatePendingHint();
}
function ruleUpdatePendingHint() {
	const el = document.getElementById('mosdns_rule_pending_hint');
	if (!el) return;
	const n = rulePendingCount();
	el.textContent = n ? _('● 有 %d 项未保存的更改, 请点页面底部"保存并应用"').format(n) : '';
	el.style.color = n ? '#c8791a' : '#888';
}
// 把 rulePending 里的全部暂存一次性提交到后端; 只由「保存并应用」调用,「保存」不调用
function ruleFlushPending() {
	const ids = Object.keys(rulePending);
	if (ids.length === 0) return Promise.resolve();
	// 即将改写后端规则: 递增代次作废此前所有在途的 rule_list 拉取,
	// 防止删除前发出的旧快照晚到、把页面回退成"都还在"的旧状态。
	ruleFetchGen++;
	const jobs = ids.map(id => {
		const p = rulePending[id];
		const req =
			p.op === 'del'
				? callRuleDelete(id)
				: callRuleSave({
						id: p.rule.id,
						name: p.rule.name,
						type: p.rule.type,
						file: p.rule.file,
						url: p.rule.url,
						filter: p.rule.filter,
						enabled: !!p.rule.enabled,
						update_time: p.rule.update_time,
						last_update: p.rule.last_update || 0
					});
		return req
			.then(res => {
				if (res && res.error) throw new Error(res.error);
				return { id: id, renamed: res && res.renamed };
			})
			.catch(e => e);
	});
	return Promise.all(jobs).then(results => {
		let ok = 0;
		const errs = [];
		const newIds = [];
		const renames = [];
		results.forEach((r, i) => {
			if (r instanceof Error) {
				errs.push(r.message);
				return;
			}
			// 记录本次新增且保存成功的规则 id, 提交后自动下载其订阅文件
			const p = rulePending[ids[i]];
			if (p && p.isNew) newIds.push(p.rule.id);
			if (r.renamed) renames.push(r.renamed);
			// 乐观同步后端快照 lastRuleRes: 提交成功后立即把本次变更反映进去。
			// 否则 refreshAfterSave 的权威拉取一旦因 rpcd 忙失败/延迟, 缓存仍是
			// 提交前的旧状态, 下一次 refresh() 的 renderRules(lastRuleRes) 就会
			// 闪出"刚删掉的规则还在"(如先删A再删B, 保存B后先闪出两条都在)。
			// 这里只同步后端真实状态(del 移除 / save 覆盖, 保留 count/mtime),
			// 暂存叠加仍由 renderRules 依据 rulePending 实时计算。
			if (lastRuleRes && lastRuleRes.rules && p) {
				if (p.op === 'del') {
					lastRuleRes.rules = lastRuleRes.rules.filter(x => x.id !== ids[i]);
				} else if (p.op === 'save') {
					const idx = lastRuleRes.rules.findIndex(x => x.id === p.rule.id);
					const old = idx >= 0 ? lastRuleRes.rules[idx] : {};
					const snap = Object.assign({}, old, p.rule);
					if (idx >= 0) lastRuleRes.rules[idx] = snap;
					else lastRuleRes.rules.push(snap);
				}
			}
			ok++;
			delete rulePending[ids[i]];
		});
		ruleUpdatePendingHint();
		editFocusId = null; // 提交完成(成功项已落盘), 退出编辑聚焦态
		// 关键: 提交落盘 + lastRuleRes 乐观同步已完成, 立刻同步重绘一次表格。
		// 不能等 handleSave 里 map.save() 走完才重绘(ruleMgrRefresh old 路径),
		// 否则这段空窗页面停留在旧 DOM → "先闪旧列表, 约 1 秒后才跳新列表"。
		// 此时 rulePending 成功项已删、失败项仍是暂存态, renderRules 会正确合并。
		if (ruleMgrRenderNow) ruleMgrRenderNow();
		if (errs.length)
			ui.addTimeLimitedNotification(null, E('p', _('更改保存失败: %s').format(errs.join('; '))), 5000, 'error');
		else if (ok) {
			ui.addTimeLimitedNotification(null, E('p', _('已保存 %d 项更改').format(ok)), 5000, 'info');
			// 文件名已重命名: 物理文件已改名, 但 config_custom.yaml 里的路径引用是手写的,
			// 需要提示用户同步修改, 否则 mosdns 重启后加载不到新文件。
			if (renames.length) {
				const detail = renames.map(x => x.from + ' → ' + x.to).join('; ');
				ui.addTimeLimitedNotification(
					null,
					E('p', _('规则文件已重命名: %s; 请同步修改 /etc/mosdns/config_custom.yaml 中的引用并重启 mosdns 生效').format(detail)),
					8000,
					'info'
				);
			}
			// 首次新增的订阅规则: 只记录 id, 不在这里立即下载。
			// 必须等 handleSaveApply 整条链结束(UCI 保存 -> apply -> refreshAfterSave 重建
			// 表格)后再触发自动下载, 否则: (1) 此时启动的日志轮询握住旧 logPre, 马上被
			// renderRules 的 wrap.innerHTML='' 销毁, 后续日志写到游离节点上看不见;
			// (2) 保存阶段的多个 UCI/RPC 与下载争抢单线程 rpcd, 轮询会连续超时提前放弃。
			if (newIds.length) pendingAutoDownloadIds = newIds.slice();
		}
	});
}

// 轮询后端更新日志直到 running=false, 结束后把结果交给 doneCb(通常是 refresh)
// 注意: resolveDefault 会把 RPC 失败吞成 {}, 旧逻辑 !res.running 对 {} 成立,
// 会把查询失败误判成"更新已结束", 日志停在半途不再刷新。
// 只有明确拿到 running===false 才算结束; 查询失败时保留上次日志继续轮询。
function ruleMgrPollLog(logPre, doneCb, misses) {
	const failed = misses || 0;
	return L.resolveDefault(callRuleLog(), null).then(res => {
		if (!res || res.error || typeof res.running !== 'boolean') {
			// 连续失败 10 次(约 15s)才放弃, 避免后端永久异常时无限轮询
			if (failed >= 9) {
				ui.addTimeLimitedNotification(null, E('p', _('更新日志查询失败, 请刷新页面后查看')), 5000, 'error');
				doneCb(res || {});
				return;
			}
			window.setTimeout(() => ruleMgrPollLog(logPre, doneCb, failed + 1), 1500);
			return;
		}
		if (res.log != null) {
			ruleLogText = res.log || '';
			// 关键: 表格在轮询期间可能被 refreshAfterSave 重建(wrap.innerHTML=''),
			// 第一次拿到的 logPre 会变成游离节点, 继续写它页面就停在半途 → "日志显示一半"。
			// 每轮都重新查询当前 DOM 里的日志节点; 配合 buildUI 用 ruleLogText 快照填充
			// 新建的 <pre>, 重建瞬间新节点即带已累积的全部日志, 之后继续滚动追加。
			const curPre = document.querySelector('#mosdns_rule_log') || logPre;
			if (curPre) {
				curPre.style.display = 'block';
				curPre.textContent = ruleLogText || _('(暂无输出)');
				curPre.scrollTop = curPre.scrollHeight;
			}
		}
		if (!res.running) {
			doneCb(res);
		} else {
			window.setTimeout(() => ruleMgrPollLog(logPre, doneCb, 0), 1500);
		}
	});
}

function ruleMgrEditModal(rule, onSaved) {
	const isEdit = !!rule;
	const typeSel = E('select', { class: 'cbi-input-select' });
	[
		['domain', '域名'],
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
		placeholder: 'https://.../gfw.txt (仅支持 .txt; 留空表示手动维护)'
	});
	const nameIn = E('input', {
		type: 'text',
		class: 'cbi-input-text',
		value: rule ? rule.file : '',
		placeholder: '留空自动取 URL 文件名; 填 ABC 自动补全为 ABC.txt'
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
		value: String(rule ? rule.update_time || '04:30' : '04:30'),
		placeholder: '04:30 或 04:30,16:00'
	});
	const autoCb = E('input', { type: 'checkbox' });
	autoCb.checked = rule ? !!rule.enabled : true;
	// 弹窗内容不在 form / cbi-section 上下文里, 主题的 .cbi-value 布局规则不命中,
	// 且该主题的 padding 只给 .td/.th 等特定 class; 结果就是标签与输入框零间距粘连。
	// 这里用独立作用域 CSS 显式定义行、标签、输入框、说明文字的间距, 不依赖主题。
	const MODAL_CSS = [
		'.mosdns-rule-form{box-sizing:border-box;min-width:380px;padding:6px 4px 2px}',
		'.mosdns-rule-form .mosdns-rf-row{display:flex;align-items:flex-start;gap:14px;margin:0 0 12px}',
		'.mosdns-rule-form .mosdns-rf-label{flex:0 0 118px;width:118px;box-sizing:border-box;text-align:right;padding-top:7px;font-weight:600;white-space:nowrap}',
		'.mosdns-rule-form .mosdns-rf-field{flex:1 1 auto;min-width:0;display:flex;flex-direction:column}',
		'.mosdns-rule-form .mosdns-rf-field input[type=text],.mosdns-rule-form .mosdns-rf-field input[type=number],.mosdns-rule-form .mosdns-rf-field select{width:100%;box-sizing:border-box;margin:0}',
		'.mosdns-rule-form .mosdns-rf-hint{color:#888;font-size:11px;line-height:1.4;margin-top:4px;white-space:normal}',
		'.mosdns-rule-form .mosdns-rf-check{display:flex;align-items:center;gap:8px;padding-top:5px;flex-wrap:wrap}',
		'.mosdns-rule-form .mosdns-rf-footer{margin-top:4px;padding-top:12px;border-top:1px solid rgba(127,127,127,.25);text-align:right}'
	].join('');
	const st = document.createElement('style');
	st.textContent = MODAL_CSS;
	const hint = t => E('small', { class: 'mosdns-rf-hint' }, _(t));
	const row = (label, input, desc) =>
		E('div', { class: 'mosdns-rf-row' }, [
			E('label', { class: 'mosdns-rf-label' }, _(label)),
			E('div', { class: 'mosdns-rf-field' }, desc ? [input, hint(desc)] : [input])
		]);
	// 与勾选框统一: 弹窗"确定"只把整条规则写入暂存区, 点页面底部"保存并应用"才写后端
	const save = () => {
		const u = urlIn.value.trim();
		// URL 仅限 .txt 格式的规则文件; 存量规则的 URL 保持不变时豁免
		// (兼容早期 china_domain 的 accelerated-domains.china.conf 源)
		const urlChanged = !rule || rule.url !== u;
		if (urlChanged && !/^https?:\/\/[^\s]+\.txt(\?|#|$)/i.test(u)) {
			ui.addTimeLimitedNotification(null, E('p', _('URL 仅支持下载 .txt 格式的规则文件')), 5000, 'error');
			return;
		}
		// 名称留空 → 取 URL 原始文件名; 填了 → 自动补全 .txt 后缀
		const raw = nameIn.value.trim();
		let f = raw ? raw : urlBasename(u);
		if (!f) {
			ui.addTimeLimitedNotification(null, E('p', _('无法从 URL 解析文件名, 请填写名称')), 5000, 'error');
			return;
		}
		if (!/\.txt$/i.test(f)) f = f + '.txt';
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.txt$/i.test(f)) {
			ui.addTimeLimitedNotification(
				null,
				E('p', _('名称(文件名)只能包含字母数字 . _ - 且以 .txt 结尾')),
				5000,
				'error'
			);
			return;
		}
		const ut = timeIn.value.trim();
		if (!/^([01]?\d|2[0-3]):[0-5]\d(, *([01]?\d|2[0-3]):[0-5]\d)*$/.test(ut)) {
			ui.addTimeLimitedNotification(null, E('p', _('更新时间格式应为 HH:MM, 多个时刻用英文逗号分隔')), 5000, 'error');
			return;
		}
		const newRule = {
			id: rule ? rule.id : f,
			file: f,
			name: f,
			type: typeSel.value,
			url: u,
			filter: rule ? rule.filter : '',
			enabled: autoCb.checked,
			update_time: ut,
			last_update: rule ? rule.last_update || 0 : 0
		};
		ruleStageSave(newRule, rule ? rule.id : null, !rule);
		ui.hideModal();
		ui.addTimeLimitedNotification(null, E('p', _('更改已暂存, 点页面底部"保存并应用"后生效')), 5000, 'info');
		onSaved();
	};
	// 新版 LuCI 的 ui.showModal(title, children, ...classes) 没有 buttons 参数,
	// 按钮必须作为 children 的一部分放进 div.right, 并用函数型 click attrs 注册事件。
	const footer = E('div', { class: 'right mosdns-rf-footer' }, [
		E('button', { class: 'btn', click: () => ui.hideModal() }, _('取消')),
		' ',
		E('button', { class: 'btn cbi-button-positive important', click: save }, _('确定'))
	]);
	const body = E('div', { class: 'mosdns-rule-form' }, [
		st,
		row('类型', typeSel, '规则类型'),
		row('URL', urlIn, '规则的下载地址; 仅支持 .txt 格式的规则文件'),
		row('文件名', nameIn, '规则下载后保存的文件名; 留空自动取 URL 中的文件名; 填 ABC 自动补全为 ABC.txt'),
		row('更新时间（每天）', timeIn, '每天在此时刻自动下载更新; 多个时刻用英文逗号分隔, 如 04:30,16:00'),
		row(
			'自动更新',
			E('div', { class: 'mosdns-rf-check' }, [autoCb, hint('勾选并保存后, 每天按上面的时刻自动下载更新')]),
			null
		),
		footer
	]);
	ui.showModal(isEdit ? _('编辑规则') : _('新增订阅规则'), body);
}

// initialData: 由 view.load() 预取的首屏规则数据; 有则同步渲染(页面打开即完整显示),
// 无则异步拉取。后续刷新(保存/更新/重置后)仍走异步 refresh()。
function ruleManagerPanel(initialData) {
	// 标题与描述也放进本容器内同步构建(不再交给 Map 的 title/description 渲染),
	// 否则 LuCI 会先渲染 Map 标题, 再把本容器作为 option 异步挂载, 造成「先标题、后表格」的分段观感。
	const wrap = E('div', { id: 'mosdns_rule_mgr' });
	let updating = false;
	// 「更新」两段式确认: 第一次点击变红底「确认」, 再点才真正更新; 5 秒不点自动还原
	let confirmId = null;
	let confirmBtn = null; // 处于确认态的按钮 DOM, 还原时需要把它的文案/颜色恢复
	let confirmEdit = null; // 确认态期间同步禁用/蒙灰的同行「编辑」「删除」按钮
	let confirmDel = null;
	let confirmTimer = null;
	const resetConfirm = () => {
		if (confirmTimer) {
			window.clearTimeout(confirmTimer);
			confirmTimer = null;
		}
		if (confirmBtn) {
			confirmBtn.textContent = _('更新');
			confirmBtn.style.background = '#28a745';
			confirmBtn.style.borderColor = '#28a745';
			confirmBtn = null;
		}
		// 还原确认态期间被禁用蒙灰的编辑/删除按钮
		if (confirmEdit) {
			confirmEdit.disabled = false;
			confirmEdit.style.opacity = '';
			confirmEdit = null;
		}
		if (confirmDel) {
			confirmDel.disabled = false;
			confirmDel.style.opacity = '';
			confirmDel = null;
		}
		confirmId = null;
	};
	// 用给定的数据同步渲染表格(首屏用 load() 预取的数据, 后续用异步拉取的数据)。
	// lastRuleRes 在模块级维护: renderRules 每次成功拿到数据都会刷新它,
	// ruleFlushPending 提交成功后也会乐观同步它, 保证缓存重绘永远基于最新状态。
	const renderRules = res => {
		// 注意: 整表重建不复位「更新」确认态——确认态在 buildUI 里按 confirmId
		// 重新挂到新 DOM 上(见行构建处的"确认态跨重建恢复"), 否则删除触发的
		// 延迟渲染会把用户刚点的红「确认」抹掉, 防误触形同虚设。
		// 后端超时/无响应时 resolveDefault 会给 {}, 绝不能拿空数据清空表格:
		// 有缓存就用缓存重绘顶上, 否则提示错误并保留现状
		if (!res || !res.rules) {
			if (lastRuleRes) {
				renderRules(lastRuleRes);
				return;
			}
			ui.addTimeLimitedNotification(null, E('p', _('规则列表加载失败: 后端无响应')), 5000, 'error');
			return;
		}
		lastRuleRes = res;
		// 合并暂存显示: 待删除的行隐藏, 待保存的用暂存值覆盖, 纯新增(后端暂无)的插入
		const backend = ((res && res.rules) || []).filter(r => r.url && String(r.url).trim() !== '');
		const rules = [];
		backend.forEach(r => {
			const p = rulePending[r.id];
			// 待删除行不隐藏, 标记后灰显展示, 与"已删除"区分开
			if (p && p.op === 'del') {
				rules.push(Object.assign({}, r, { _pendingDel: true }));
				return;
			}
			rules.push(p && p.op === 'save' ? Object.assign({}, r, p.rule) : r);
		});
		Object.keys(rulePending).forEach(id => {
			const p = rulePending[id];
			if (p.op === 'save' && !rules.some(r => r.id === id))
				rules.push(Object.assign({ count: 0, exists: false, mtime: 0, _new: !!p.isNew }, p.rule));
		});
		wrap.innerHTML = '';
		// 标题与描述随表格一起同步渲染, 保证页面一次成型(不依赖 Map 的分段挂载)。
		wrap.appendChild(E('h2', { name: 'content' }, _('Rule Subscriptions')));
		wrap.appendChild(
			E('div', { class: 'cbi-map-descr' }, _('Manage subscription rule files downloaded into /etc/mosdns/rule/.'))
		);
		wrap.appendChild(buildUI(rules, Number(res && res.mosdns_start) || 0));
		ruleUpdatePendingHint();
	};
	// RPC 合并窗口: 连点删除/撤销时每次都调 refresh, 不合并的话 rpcd(单线程)
	// 会被 rule_list 打爆, 超时请求被 resolveDefault 吞成空数据进而清空表格
	// (实测 30 并发 8 超时)。同步先用缓存重绘保证即时反馈, RPC 尾随合并 300ms。
	let refreshTimer = null;
	const refresh = () => {
		if (lastRuleRes) renderRules(lastRuleRes);
		if (refreshTimer) window.clearTimeout(refreshTimer);
		const gen = ruleFetchGen; // 记录本次拉取代次, 返回时校验
		refreshTimer = window.setTimeout(() => {
			refreshTimer = null;
			L.resolveDefault(callRuleList(), null)
				.then(res => {
					// 期间若有保存/更新的新拉取发起, 本次结果已过期, 丢弃以免页面回退旧状态
					if (gen !== ruleFetchGen) return;
					renderRules(res);
				})
				.catch(e => {
					if (gen !== ruleFetchGen) return;
					// 失败不清空表格, 保留上次有效渲染
					ui.addTimeLimitedNotification(null, E('p', _('规则列表加载失败: %s').format(e.message)), 5000, 'error');
				});
		}, 300);
		return Promise.resolve();
	};
	// 保存/保存并应用后的强制刷新: 不能复用上面那个"先缓存重绘"的 refresh,
	// 否则刚提交的更改会被旧缓存盖住, 只有手动刷新页面才看得到。
	// 这里直接拉一次最新 rule_list; rpcd 正忙时最多再试 2 次。
	const refreshAfterSave = attempt => {
		const n = attempt || 0;
		if (refreshTimer) {
			window.clearTimeout(refreshTimer);
			refreshTimer = null;
		}
		// 保存后的拉取是权威结果: 递增代次作废此前所有在途拉取(含刚被清掉的 refresh 尾随),
		// 并记录本次代次; 若期间又被更新的拉取取代, 本结果过期则丢弃。
		const gen = ++ruleFetchGen;
		return L.resolveDefault(callRuleList(), null)
			.then(res => {
				if (gen !== ruleFetchGen) return; // 已被更新的拉取取代, 丢弃
				if (res && res.rules) {
					renderRules(res);
					return;
				}
				if (n < 2) {
					window.setTimeout(() => refreshAfterSave(n + 1), 600);
					return;
				}
				ui.addTimeLimitedNotification(null, E('p', _('规则列表加载失败: 后端无响应')), 5000, 'error');
			})
			.catch(e => {
				if (n < 2) {
					window.setTimeout(() => refreshAfterSave(n + 1), 600);
					return;
				}
				ui.addTimeLimitedNotification(null, E('p', _('规则列表加载失败: %s').format(e.message)), 5000, 'error');
			});
	};
	// 保存/保存并应用后的表格刷新: 必须先用刚乐观同步的 lastRuleRes 立即重绘,
	// 再拉权威数据校正。只做异步拉取(旧实现)会导致: 提交后页面停留在上一次的
	// 旧 DOM(完整旧列表), 要等 callRuleList 经 rpcd 单线程排队(刚处理完 N 个
	// callRuleSave + commit + apply, 约1秒)返回才重绘 → 表现为"先刷出原来已
	// 存在的规则, 约1秒后才跳到含新增规则的页面"。乐观重绘让新增规则立刻可见,
	// 权威拉取随后补齐规则数/mtime, 两者数据一致, 不会有旧→新的大跳变。
	ruleMgrRefresh = () => {
		if (lastRuleRes) renderRules(lastRuleRes);
		return refreshAfterSave();
	};
	// 提交落盘后立即同步重绘(不发 RPC、不等 map.save), 供 ruleFlushPending 调用,
	// 消除"保存并应用后先闪旧列表约 1 秒"的空窗。
	ruleMgrRenderNow = () => {
		if (lastRuleRes) renderRules(lastRuleRes);
	};
	// 整表按钮锁定: 后台更新期间禁用并蒙灰所有行的「更新/编辑/删除(撤销)」按钮,
	// 防止更新进行中再改动规则造成状态混乱; 更新结束(含失败)后解锁,
	// 随后 refresh() 重建表格时按各行的暂存状态重新决定按钮可用性
	const setRowButtonsLocked = lock => {
		wrap.querySelectorAll('tbody button').forEach(b => {
			b.disabled = lock;
			b.style.opacity = lock ? 0.45 : '';
		});
	};
	const startUpdate = (id, btn) => {
		if (updating) return;
		updating = true;
		// 新一轮更新: 递增代次作废上一次的收起定时器, 并清掉可能残留的旧定时器
		ruleLogGen++;
		if (ruleLogHideTimer) {
			window.clearTimeout(ruleLogHideTimer);
			ruleLogHideTimer = null;
		}
		ruleLogText = ''; // 后端每次更新都会清空日志文件, 旧快照不再有效
		// 立刻藏起上一轮的旧日志, 避免新更新未产出日志前残留旧内容
		const oldLogPre = wrap.querySelector('#mosdns_rule_log');
		if (oldLogPre) {
			oldLogPre.style.display = 'none';
			oldLogPre.textContent = '';
		}
		if (btn) btn.disabled = true;
		setRowButtonsLocked(true);
		L.resolveDefault(callRuleUpdate(id), {})
			.then(res => {
				if (!res || res.error || res.success === false) {
					updating = false;
					if (btn) btn.disabled = false;
					setRowButtonsLocked(false);
					ui.addTimeLimitedNotification(null, E('p', (res && res.error) || _('更新请求失败')), 5000, 'error');
					return;
				}
				ui.addTimeLimitedNotification(
					null,
					E('p', _('已开始后台更新 %d 条规则...').format(res.count || 0)),
					5000,
					'info'
				);
				// 动态查询当前日志节点: 表格可能正在被 refreshAfterSave 重建,
				// 缓存的旧节点是游离的, 写到它页面上什么都看不到。
				const logPre = document.querySelector('#mosdns_rule_log');
				if (logPre) {
					logPre.style.display = 'block';
					logPre.textContent = '';
				}
				const gen = ruleLogGen; // 记录本轮代次, 收起时校验防误关新一轮
				ruleMgrPollLog(logPre || E('pre'), () => {
					updating = false;
					setRowButtonsLocked(false);
					resetConfirm(); // 清掉可能残留的「确认」态, 避免重建表格时错误恢复
					// 更新完成后必须直接拉一次最新 rule_list(带重试), 不能用"缓存优先"的
					// refresh(): 后者先拿下载前的 lastRuleRes 重绘, 300ms 后那次异步拉取
					// 一旦超时被吞成空数据就回退旧缓存, 规则数/最后更新时间会停在旧值。
					refreshAfterSave();
					// 更新结束: 日志保留数秒供查看, 之后自动清空快照并隐藏日志区。
					// 用代次校验: 若期间又发起新一轮更新, 本定时器不再动手, 交给新一轮。
					if (ruleLogHideTimer) window.clearTimeout(ruleLogHideTimer);
					ruleLogHideTimer = window.setTimeout(() => {
						if (gen !== ruleLogGen) return;
						ruleLogText = '';
						const lp = wrap.querySelector('#mosdns_rule_log');
						if (lp) {
							lp.style.display = 'none';
							lp.textContent = '';
						}
						ruleLogHideTimer = null;
					}, RULE_LOG_HIDE_DELAY);
				});
				if (!logPre) {
					const timer = window.setInterval(() => {
						const lp = wrap.querySelector('#mosdns_rule_log');
						if (lp) {
							lp.style.display = 'block';
							clearInterval(timer);
						}
					}, 300);
				}
			})
			.catch(e => {
				updating = false;
				if (btn) btn.disabled = false;
				setRowButtonsLocked(false);
				ui.addTimeLimitedNotification(null, E('p', _('更新失败: %s').format(e.message)), 5000, 'error');
			});
	};
	// 供新增规则保存后调用: 复用 startUpdate 的日志轮询 + 结束刷新, btn 为空(没有触发按钮)
	ruleMgrAutoUpdate = rid => startUpdate(rid, null);
	const buildUI = (rules, mosdnsStart) => {
		const box = E('div', {});
		// bootstrap 主题的 padding 只作用于 .td/.th class (LuCI 用 div 模拟表格),
		// 原生 td/th 不匹配; 叠加全局 border-spacing:0 会导致相邻列零间距、内容粘连。
		// 这里补一段作用域 CSS, 显式给单元格加间距并禁止折行。
		const st = document.createElement('style');
		st.textContent = [
			'.mosdns-rule-table th,.mosdns-rule-table td{padding:6px 10px;vertical-align:middle;white-space:nowrap}',
			'.mosdns-rule-table th{text-align:left;font-weight:600}',
			'.mosdns-rule-table td{border-top:1px solid rgba(127,127,127,.18)}'
		].join('');
		box.appendChild(st);
		const head = E('div', { style: 'display:flex;gap:8px;margin-bottom:8px;align-items:center;flex-wrap:wrap' }, [
			E(
				'button',
				{ class: 'cbi-button cbi-button-add', click: () => ruleMgrEditModal(null, refresh) },
				'+ ' + _('新增订阅规则')
			),
			E(
				'button',
				{
					class: 'cbi-button cbi-button-positive important',
					title: _('更新所有配置了下载地址的规则; 勾选"自动更新"仅控制定时任务'),
					click: ev => {
						if (updating) return;
						// 先弹窗二次确认再执行, 避免误点触发全量下载;
						// 按钮引用要在弹窗回调外捕获, 弹窗里 ev.target 是确认按钮
						const btn = ev.target;
						const body = E('div', { style: 'min-width:340px' }, [
							E('p', { style: 'line-height:1.5;margin:0' },
								_('点击确认将会立即进行全部订阅规则文件的覆盖更新。更新期间，所有规则的操作都将被锁定。')
							),
							E('div', { class: 'right', style: 'margin-top:16px' }, [
								E('button', { class: 'btn', click: () => ui.hideModal() }, _('取消')),
								' ',
								E('button', {
									class: 'btn cbi-button-positive important',
									click: () => {
										ui.hideModal();
										startUpdate('all', btn);
									}
								}, _('确认'))
							])
						]);
						ui.showModal(_('更新 MosDNS 全部订阅规则'), body);
					}
				},
				_('更新全部规则')
			),
			E(
				'span',
				{ style: 'font-size:12px;color:#888' },
				_(
					'所有更改需点页面底部"保存并应用"后生效; 删除规则会一并删除对应订阅文件(即使该文件仍被 mosdns 配置引用; config 引用行不会改动)'
				)
			)
		]);
		box.appendChild(head);
		const tbl = E('table', { class: 'table cbi-table mosdns-rule-table' });
		tbl.appendChild(
			E(
				'thead',
				{},
				E('tr', {}, [
					E('th', { style: 'text-align:center' }, _('规则状态')),
					E('th', { style: 'text-align:center' }, _('自动更新')),
					E('th', { style: 'text-align:center' }, _('类型')),
					E('th', { style: 'text-align:center' }, _('文件名')),
					E('th', {}, _('URL')),
					E('th', { style: 'text-align:center' }, _('规则数')),
					E('th', { style: 'text-align:center' }, _('定时更新')),
					E('th', { style: 'text-align:center' }, _('最后更新时间')),
					E('th', {})
				])
			)
		);
		const tbody = E('tbody', {});
		rules.forEach(r => {
			const pend = r._pendingDel ? { op: 'del' } : rulePending[r.id];
			// 编辑聚焦态: 焦点行(正在编辑/新增的待应用行)独占操作, 其他行整行蒙灰且不可操作
			const isFocus = !!editFocusId && r.id === editFocusId && !!pend && pend.op === 'save';
			const otherLocked = !!editFocusId && !isFocus;
			// 蒙灰不再作用于整行: 仅给内容单元格降透明度, "(待删除)"标记与"撤销"按钮保持原色
			const dim = pend && pend.op === 'del' ? 'opacity:.45;' : '';
			const tr = E('tr', { class: 'cbi-rowstyle', style: otherLocked ? 'opacity:.45' : '' });
			const cb = E('input', { type: 'checkbox' });
			cb.checked = !!r.enabled;
			cb.disabled = !r.url || (pend && pend.op === 'del') || otherLocked;
			cb.addEventListener('change', () => {
				ruleSetPending(r.id, r, cb.checked); // 只暂存, 等"保存并应用"提交
			});
			// 规则状态: mosdns v5 需重启才 reload 规则文件。最近一次启动/重启时间晚于
			// 该文件 mtime(即界面显示的"最后更新时间")则视为已生效, 否则需重启。
			const effective = !!r.mtime && mosdnsStart > 0 && Number(r.mtime) <= mosdnsStart;
			const statusTip = !mosdnsStart
				? _('mosdns 未运行')
				: effective
					? _('mosdns 已加载当前规则文件')
					: _('规则文件晚于 mosdns 启动时间, 需重启 mosdns 加载');
			tr.appendChild(
				E(
					'td',
					{ style: 'text-align:center' },
					E(
						'span',
						{
							style: 'color:' + (effective ? '#28a745' : '#c8791a') + ';font-weight:600',
							title: statusTip
						},
						effective ? _('已生效') : _('未生效')
					)
				)
			);
			tr.appendChild(E('td', { style: 'text-align:center' }, cb));
			tr.appendChild(E('td', { style: dim + 'text-align:center' }, ruleTypeName(r.type)));
			tr.appendChild(
				E(
					'td',
					{ style: 'font-family:monospace;font-size:12px;text-align:center' },
					pend
						? [
								// 删除线与蒙灰只作用文件名, "(待删除)"标记本身不受影响
								E('span', { style: pend.op === 'del' ? 'opacity:.45;text-decoration:line-through' : '' }, r.file),
								E(
									'span',
									{ style: 'color:#c8791a;font-size:11px;margin-left:4px' },
									pend.op === 'del' ? '(待删除)' : '(待应用)'
								)
							]
						: r.file
				)
			);
			const urlTd = E(
				'td',
				{ style: dim + 'max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px' },
				r.url || '-'
			);
			urlTd.title = r.url || '';
			tr.appendChild(urlTd);
			tr.appendChild(E('td', { style: dim + 'text-align:center' }, ruleCountFmt(r.count, r.exists)));
			tr.appendChild(E('td', { style: dim + 'text-align:center' }, r.update_time || '04:30'));
			tr.appendChild(E('td', { style: dim + ';text-align:center' }, ruleTimeFmt(r.mtime)));
			// 注意: E() 会把函数型 attrs 注册为同名事件(addEventListener)。
			// 不能给按钮的 click 属性直接赋值, 那只是覆盖原生 click() 方法, 点击不会触发。
			const updBtn = E(
				'button',
				{
					class: 'cbi-button cbi-button-apply',
					style: 'margin-right:4px;background:#28a745;border-color:#28a745;color:#fff',
					click: () => {
						if (updating) return;
						if (confirmId !== r.id) {
							// 第一次点击: 仅进入确认态(红底「确认」), 防误触; 5 秒后自动还原。
							// 确认态期间同行的编辑/删除按钮禁用并蒙灰, 与待删除行的呈现一致
							resetConfirm();
							confirmId = r.id;
							confirmBtn = updBtn;
							confirmEdit = editBtn;
							confirmDel = delBtn;
							updBtn.textContent = _('确认');
							updBtn.style.background = '#dc3545';
							updBtn.style.borderColor = '#dc3545';
							editBtn.disabled = true;
							delBtn.disabled = true;
							editBtn.style.opacity = 0.45;
							delBtn.style.opacity = 0.45;
							confirmTimer = window.setTimeout(resetConfirm, 5000);
							return;
						}
						resetConfirm();
						startUpdate(r.id, updBtn);
					}
				},
				_('更新')
			);
			updBtn.disabled = !r.url || updating || (pend && pend.op === 'del') || otherLocked;
			// 编辑聚焦行(含纯新增待应用行): 仅视觉隐藏「更新」按钮(visibility:hidden 保留占位),
			// 这样「编辑」「撤销」的位置与其他行完全一致, 不左移
			if (isFocus || r._new) {
				updBtn.style.visibility = 'hidden';
				updBtn.disabled = true;
			}
			const editBtn = E(
				'button',
				{ class: 'cbi-button cbi-button-edit', style: 'margin-right:4px', click: () => ruleMgrEditModal(r, refresh) },
				_('编辑')
			);
			editBtn.disabled = (pend && pend.op === 'del') || otherLocked;
			// 暂存中的行(待删除/待应用)删除按钮变为"撤销", 一键清掉该行未提交的暂存
			// 删除仅写入暂存区(行变灰显"待删除", 可随时点"撤销"恢复),
			// 点页面底部"保存并应用"才真正移除记录, 操作完全可逆, 无需二次确认
			// 删除: 白底红字(主题默认 remove 样式); 撤销(暂存待删除行): 红底白字
			const delBtn = E(
				'button',
				{
					class: 'cbi-button cbi-button-remove',
					title: pend
						? _('撤销删除')
						: _('删除记录并删除订阅文件(即使仍被 mosdns 配置引用, config 引用行不会改动); 点保存并应用后生效'),
					style: pend ? 'margin-right:4px;background:#dc3545;border-color:#dc3545;color:#fff' : 'margin-right:4px',
					click: () => {
						if (otherLocked) return;
						if (pend) {
							delete rulePending[r.id];
							if (editFocusId === r.id) editFocusId = null; // 撤销焦点行则退出聚焦态
							ruleUpdatePendingHint();
							refresh();
							return;
						}
						ruleStageDelete(r.id);
						refresh();
					}
				},
				pend ? _('撤销') : _('删除')
			);
			delBtn.disabled = otherLocked;
			// 确认态跨重建恢复: 表格重绘(删除/撤销触发的缓存渲染、延迟 RPC 渲染)
			// 会销毁处于确认态的按钮 DOM。若不重新挂载, 残留的 confirmId 会让
			// 同一行的新按钮被状态机当作"第二次点击", 单击即触发真实更新;
			// 若粗暴 resetConfirm, 又会把用户刚点的红「确认」抹掉(定时器被清,
			// 防误触失效)。这里按 confirmId 把新按钮重新置为红「确认」,
			// 恢复同行编辑/删除的禁用蒙灰, 5 秒定时器保持原有节奏不变。
			if (confirmId === r.id && confirmBtn) {
				confirmBtn = updBtn;
				updBtn.textContent = _('确认');
				updBtn.style.background = '#dc3545';
				updBtn.style.borderColor = '#dc3545';
				confirmEdit = editBtn;
				editBtn.disabled = true;
				editBtn.style.opacity = 0.45;
				confirmDel = delBtn;
				delBtn.disabled = true;
				delBtn.style.opacity = 0.45;
			}
			// 统一渲染三个按钮; 聚焦行的更新按钮只是 visibility:hidden 占位, 位置不移动
			tr.appendChild(E('td', {}, [updBtn, editBtn, delBtn]));
			tbody.appendChild(tr);
		});
		tbl.appendChild(tbody);
		box.appendChild(tbl);
		// 未保存提示放在表格最后一行: 放在表头上方时, 提示出现/消失会把
		// 表头和整个表格往下顶一行, 视觉跳动明显; 放在表格下方则只影响尾部。
		box.appendChild(
			E('span', {
				id: 'mosdns_rule_pending_hint',
				style: 'display:block;margin-top:8px;font-size:12px;font-weight:bold'
			}, '')
		);
		box.appendChild(
			E(
				'pre',
				{
					id: 'mosdns_rule_log',
					style:
						(ruleLogText ? 'display:block;' : 'display:none;') +
						'background:#1e1e28;color:#ccc;padding:10px;border-radius:6px;font-size:12px;max-height:220px;overflow:auto;margin-top:10px;white-space:pre-wrap'
				},
				ruleLogText || _('更新日志')
			)
		);
		return box;
	};
	// 首屏: 有 load() 预取数据就同步渲染(打开即显示), 否则兜底走异步拉取
	if (initialData && initialData.rules) renderRules(initialData);
	else refresh();
	return wrap;
}

return view.extend({
	// 加载阶段预取规则数据: LuCI 会等 load() 完成后才渲染, 页面打开即显示完整表格,
	// 避免"框架先出、表格异步后填"的延迟观感(与 statistics 等页面一致)。
	load() {
		return L.resolveDefault(callRuleList(), {});
	},
	handleSave(ev) {
		editFocusId = null;
		// 等 UCI 保存完成后再拉最新规则列表; 旧实现边保存边用缓存重绘,
		// 保存并应用后表格仍显示旧值, 要手动刷新页面才更新。
		return this.super('handleSave', [ev]).then(() => {
			if (ruleMgrRefresh) return ruleMgrRefresh();
		});
	},
	handleSaveApply(ev, mode) {
		return ruleFlushPending()
			.then(() => this.super('handleSaveApply', [ev, mode]))
			.then(() => {
				// 保存/应用/表格重建全部结束后再启动新增规则自动下载:
				// 此时 logPre 节点稳定, rpcd 也不再被保存阶段的 UCI 读写占用,
				// 日志轮询能一路跑到 RULES_UPDATE_DONE 并刷新出规则数/更新时间。
				const ids = pendingAutoDownloadIds;
				pendingAutoDownloadIds = null;
				if (ids && ids.length && ruleMgrAutoUpdate) ruleMgrAutoUpdate(ids.join(','));
			});
	},
	// 渲染阶段: 构建 Map, 用 DummyValue 挂载规则表格(不参与 UCI 读写)
	// data 为 load() 预取的规则数据, 传给 ruleManagerPanel 做首屏同步渲染
	render(data) {
		let m, s, o;
		// title/description 交由 ruleManagerPanel 内部同步渲染(见 renderRules), 这里传空避免重复分段挂载。
		m = new form.Map('mosdns');
		// 必须绑定具名 config section: UCI 里有 15 个匿名 rule section, 若用 anonymous TypedSection,
		// 每个 section 都会渲染一遍 _rulemgr, 导致整张表格重复出现多次。
		s = m.section(form.NamedSection, 'config', 'mosdns');
		// DummyValue 只作容器, parse 为空不参与 UCI 读写
		o = s.option(form.DummyValue, '_rulemgr');
		o.render = function () {
			return ruleManagerPanel(data);
		};
		o.parse = function () {};
		// 打通「重置」按钮: LuCI 的 reset 只回滚 UCI 未保存变更并重渲染, 不会触碰
		// 规则暂存区; 覆盖 map.reset, 点重置时同时清空规则暂存, 随后原 reset 重渲染
		// 表格即恢复后端真实状态
		const origReset = m.reset.bind(m);
		m.reset = function () {
			rulePending = {};
			editFocusId = null;
			ruleUpdatePendingHint();
			return origReset();
		};
		return m.render();
	}
});
