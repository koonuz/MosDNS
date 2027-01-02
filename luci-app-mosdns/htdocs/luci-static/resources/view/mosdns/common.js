// luci-app-mosdns 各 view 页面共享的小工具模块。
// LuCI 加载器要求模块工厂返回 Class 子类(Class.isSubclass 校验), 因此这里用
// baseclass.extend 定义实例方法; 各页面通过
//   'require view.mosdns.common as common'
// 引入。注意 loader 默认变量名会把 '.' 换成 '_', 必须显式 as 别名。
'use strict';
'require baseclass';
'require ui';

return baseclass.extend({
	// 限时通知(5 秒自动消失): 封装 ui.addTimeLimitedNotification,
	// 避免每个页面各写一份。type 可选: info(默认)/warning/error。
	notify: function(msg, type) {
		ui.addTimeLimitedNotification(null, E('p', msg), 5000, type || 'info');
	},

	// 按需注入样式表: 渲染弹窗/面板时才加载对应 CSS, 已存在同 id 的
	// <link> 则跳过。供各 view 的 ensureThemeStyles 调用, 每页传入
	// 自己的 link id 与 L.resource() 地址。
	ensureStyles: function(id, href) {
		if (document.getElementById(id))
			return;
		document.head.appendChild(E('link', {
			id: id,
			rel: 'stylesheet',
			href: href
		}));
	},

	// 通用二次确认弹窗: ui.showModal(title, body) + 取消/确认按钮。
	// 本版 LuCI 的 showModal 第三个参数是 CSS 类而非 buttons, 按钮必须放进 children。
	// paragraphs 可为字符串或字符串数组(每段一个 <p>), 也可传已构造的 DOM 节点;
	// onConfirm 在关闭弹窗后调用。opts 用于保留各页面原有按钮配色/间距:
	// cancelClass / confirmClass / confirmStyle / paragraphStyle / rowStyle /
	// minWidth / space / hideModalBeforeConfirm。
	confirm: function(title, paragraphs, onConfirm, opts) {
		opts = opts || {};
		const parts = Array.isArray(paragraphs) ? paragraphs : [paragraphs];
		const body = [];
		for (let i = 0; i < parts.length; i++) {
			const p = parts[i];
			body.push(p && p.nodeType
				? p
				: E('p', opts.paragraphStyle ? { style: opts.paragraphStyle } : {}, p));
		}

		const buttons = [
			E('button', {
				class: opts.cancelClass || 'btn',
				click: ui.hideModal
			}, _('Cancel'))
		];
		if (opts.space !== false)
			buttons.push(' ');
		buttons.push(E('button', {
			class: opts.confirmClass || 'btn cbi-button-positive important',
			style: opts.confirmStyle || undefined,
			click: function() {
				if (opts.hideModalBeforeConfirm !== false)
					ui.hideModal();
				if (onConfirm)
					onConfirm();
			}
		}, _('Confirm')));
		body.push(E('div', {
			class: 'right',
			style: opts.rowStyle || 'margin-top:16px'
		}, buttons));

		ui.showModal(title, opts.minWidth
			? E('div', { style: 'min-width:' + opts.minWidth }, body)
			: body);
	},

	// 整数加千位逗号分隔: 5630 -> 5,630 (null/undefined 视作 0)
	formatCount: function(n) {
		const s = String(n == null ? 0 : n);
		return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
	}
});
