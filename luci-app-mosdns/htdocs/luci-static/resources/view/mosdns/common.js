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
	}
});
