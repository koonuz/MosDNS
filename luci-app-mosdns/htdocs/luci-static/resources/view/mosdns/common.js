// luci-app-mosdns 各 view 页面共享的小工具模块。
// LuCI 加载器按 require 路径最后一段绑定变量名：
//   'require view.mosdns.common'  ->  common
// 这里只放跨页面完全一致或可参数化的逻辑, 避免同一份实现散落在多个 view 里。
'use strict';
'require ui';

return {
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
	}
};
