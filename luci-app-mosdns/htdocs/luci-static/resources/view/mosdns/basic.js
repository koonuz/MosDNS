// ============================================================================
// MosDNS LuCI 视图脚本 —— 对应菜单「Basic Setting」(基本设置)
// 布局参考 openwrt-nikki: 标题 + 状态表格(版本/运行状态 + 操作按钮) + 插件配置表单。
// 规则订阅表格已拆分到同目录的 subscriptions.js(一级菜单「Subscriptions」)。
// 文件结构:
//   ① require 依赖声明(本段)   ② 后端 RPC 接口声明
//   ③ 服务状态 / 工具函数      ④ view.extend 表单定义(状态区 + 插件配置项)
// 配置项全部保留: enabled / configfile / redirect / local_dns_redirect / _custom(配置编辑器)。
// ============================================================================
'use strict';
'require form';
'require fs';
'require poll';
'require rpc';
'require uci';
'require ui';
'require view';

// 系统服务状态查询(ubus 的 service list), 用于状态表的「核心状态」列
const callServiceList = rpc.declare({ object: 'service', method: 'list', params: ['name'], expect: { '': {} } });
// 取核心版本(mosdns version)与插件版本(apk/opkg 包管理器)
const callMosdns = rpc.declare({ object: 'luci.mosdns', method: 'get_version', expect: { '': {} } });
// 刷新缓存: 调用 mosdns API 的 cache flush 端点(状态区「刷新缓存」按钮)
const callFlushCache = rpc.declare({ object: 'luci.mosdns', method: 'flush_cache', expect: { '': {} } });
// 从 service list 结果中解析 mosdns 运行状态; 取不到时静默返回 false
function isServiceRunning(res) {
	let running = false;
	try {
		running = res['mosdns']['instances']['mosdns']['running'];
	} catch (e) {}
	return !!running;
}
function getServiceStatus() {
	return L.resolveDefault(callServiceList('mosdns'), {}).then(res => isServiceRunning(res));
}
// 运行状态渲染成只读 input(参考 nikki app.js 的 renderStatus):
// 由 DummyValue 的 cfgvalue 返回, 轮询时通过 updateStatus 原地更新, 不重建表格。
function renderStatus(isRunning) {
	return updateStatus(
		E('input', { id: 'core_status', style: 'border:unset;font-style:italic;font-weight:bold', readonly: '' }),
		isRunning
	);
}
function updateStatus(element, isRunning) {
	if (element) {
		element.style.color = isRunning ? 'green' : 'red';
		element.value = isRunning ? _('Running') : _('Not Running');
	}
	return element;
}
// 限时通知封装(5 秒自动消失)
function notify(msg, type) {
	ui.addTimeLimitedNotification(null, E('p', msg), 5000, type || 'info');
}
// 服务操作(重启): 执行 init 脚本对应命令, 结束后恢复按钮
function serviceAction(btn, cmd, label) {
	if (btn) btn.disabled = true;
	return fs
		.exec('/etc/init.d/mosdns', [cmd])
		.then(() => {
			if (btn) btn.disabled = false;
			notify(_('MosDNS is %s; the new configuration has taken effect').format(label));
		})
		.catch(e => {
			if (btn) btn.disabled = false;
			notify(_('Operation failed: %s').format(e.message), 'error');
		});
}
// 刷新缓存: 调后端 flush_cache(经 mosdns API 清空 cache 插件), 不动进程
function doFlushCache(btn) {
	if (btn) btn.disabled = true;
	return L.resolveDefault(callFlushCache(), {})
		.then(res => {
			if (btn) btn.disabled = false;
			if (res && res.success === false) {
				notify(res.error || _('Failed to flush cache'), 'error');
				return;
			}
			notify(_('Cache flushed'));
		})
		.catch(e => {
			if (btn) btn.disabled = false;
			notify(_('Failed to flush cache: %s').format(e.message), 'error');
		});
}
// 跳转: 在 LuCI 内部导航到指定视图(生成含 scriptname 的完整 URL, 兼容非根路径部署)
function gotoView(path) {
	window.location.href = L.url('admin', 'services', 'mosdns', path);
}
// 按需加载 CodeMirror5 与 js-yaml 静态资源, 供配置编辑器使用; render 中调用一次
async function loadCodeMirrorResources() {
	const styles = [
		'/luci-static/resources/codemirror5/theme/dracula.min.css',
		'/luci-static/resources/codemirror5/addon/lint/lint.min.css',
		'/luci-static/resources/codemirror5/codemirror.min.css'
	];
	const scripts = [
		'/luci-static/resources/codemirror5/libs/js-yaml.min.js',
		'/luci-static/resources/codemirror5/codemirror.min.js',
		'/luci-static/resources/codemirror5/addon/display/autorefresh.min.js',
		'/luci-static/resources/codemirror5/mode/yaml/yaml.min.js',
		'/luci-static/resources/codemirror5/addon/lint/lint.min.js',
		'/luci-static/resources/codemirror5/addon/lint/yaml-lint.min.js'
	];
	const loadStyles = async () => {
		for (const href of styles) {
			const link = document.createElement('link');
			link.rel = 'stylesheet';
			link.href = href;
			document.head.appendChild(link);
		}
	};
	const loadScripts = async () => {
		for (const src of scripts) {
			const script = document.createElement('script');
			script.src = src;
			document.head.appendChild(script);
			await new Promise(resolve => (script.onload = resolve));
		}
	};
	await loadStyles();
	await loadScripts();
}

	return view.extend({
		// 保存并应用：有 UCI 变更时先 uci.apply() 把表单变更 commit 到 /etc/config/mosdns，
		// 否则 handleSave() 仅调用 uci.save()（只写入 rpcd 的 UCI 变更暂存区），
		// 此时直接 reload init 读到的仍是磁盘上的旧 enabled 值，开关不会生效。
		// 仅编辑自定义 YAML 时 UCI 暂存区为空，此时跳过 uci.apply()：
		// rpcd 在无变更时返回 UBUS_STATUS_NO_DATA(code 5)，会被误报为保存失败。
		// apply 后再显式 reload 兜底：全新安装 enabled=0 时服务可能尚未注册到 procd，
		// config.change 触发器不可用，需要手动按新值启动或停止。
		handleSaveApply(ev) {
			return this.handleSave(ev)
				.then(() => uci.changes())
				.then(changes => {
					return (Object.keys(changes || {}).length ? uci.apply() : Promise.resolve())
						.then(() => fs.exec('/etc/init.d/mosdns', ['reload']))
						.then(() => uci.changes())
						.then(latest => {
							// 直接调用 uci.apply() 绕过了 ui.changes.apply()，右上角「未保存的配置」
							// 指示器不会自动清零；按后端最新暂存区重新渲染，避免残留旧提示，
							// 也不会误清其他页面尚未应用的变更。
							ui.changes.renderChangeIndicator(latest || {});
							notify(_('MosDNS configuration saved and applied'));
							return true;
						});
				})
				.catch(e => {
					notify(_('Save & Apply failed: %s').format(e.message), 'error');
					return false;
				});
		},
		// 加载阶段: 预取核心版本 + 运行状态, 供状态区首屏同步渲染(打开即完整显示)
		load() {
		return Promise.all([L.resolveDefault(callMosdns(), null), L.resolveDefault(callServiceList('mosdns'), {})]);
	},
	// 渲染阶段: Map -> 状态 section(自定义渲染) + 插件配置 section(具名绑定 config)
	render(data) {
		let m, s, o;
		const version = data[0] && data[0].version ? data[0].version : '';
		const pluginVersion = data[0] && data[0].plugin_version ? data[0].plugin_version : '-';
		const running = isServiceRunning(data[1] || {});
		m = new form.Map(
			'mosdns',
			_('MosDNS'),
			_('MosDNS is a plugin-based DNS forwarder/traffic splitter.')
		);

		// ===== 状态区(规范写法, 参考 nikki app.js): form.TableSection =====
		// 样式全部由 LuCI 框架提供(table cbi-section-table / cbi-button-*), 无需自定义 CSS。
		// 版本用只读 Value(load 覆盖返回值, write 空), 状态用 DummyValue 返回 input,
		// 按钮用 form.Button + inputstyle(action/negative/positive/默认)。
		// TableSection 的 th/td 由框架生成, 无法在 option 上加 style; 注入 scoped CSS
		// 让状态表格的标题与内容居中(仅作用于 #cbi-mosdns-status, 不影响其他表格)。
		// 注意: 版本/状态是 input 元素, input 不继承父级 td 的 text-align,
		// 必须单独给 input 设 text-align 才会让 1.7.15-r1 / v5.3.4-r15 / 运行中 居中。
		if (!document.getElementById('mosdns_status_center')) {
			const styleEl = E('style', { id: 'mosdns_status_center' }, '#cbi-mosdns-status .cbi-section-table th, #cbi-mosdns-status .cbi-section-table td, #cbi-mosdns-status .cbi-section-table input { text-align: center; }');
			document.head.appendChild(styleEl);
		}
		s = m.section(form.TableSection, 'status', _('Status'));
		s.anonymous = true;

		o = s.option(form.Value, '_app_version', _('Package Version'));
		o.readonly = true;
		o.load = () => pluginVersion;
		o.write = () => {};

		o = s.option(form.Value, '_core_version', _('Core Version'));
		o.readonly = true;
		o.load = () => version || '-';
		o.write = () => {};

		o = s.option(form.DummyValue, '_core_status', _('Core Status'));
		o.cfgvalue = () => renderStatus(running);
		// 运行状态轮询: 原地更新 input, 不重建表格
		poll.add(() =>
			getServiceStatus().then(r => updateStatus(document.getElementById('core_status'), r))
		);

		o = s.option(form.Button, '_flush_cache');
		o.inputstyle = 'action';
		o.inputtitle = _('Flush Cache');
		o.onclick = ev => doFlushCache(ev && ev.currentTarget);

		o = s.option(form.Button, '_restart');
		o.inputstyle = 'negative';
		o.inputtitle = _('Restart Service');
		o.onclick = ev => serviceAction(ev && ev.currentTarget, 'restart', _('Restart'));

		o = s.option(form.Button, '_core_manager');
		o.inputstyle = 'positive';
		o.inputtitle = _('Core Management');
		o.onclick = () => gotoView('core');

		o = s.option(form.Button, '_data_panel');
		o.inputtitle = _('Dashboard');
		o.onclick = () => gotoView('statistics');

		const cmReady = loadCodeMirrorResources();

		// ===== 插件配置区: 保留原有全部配置项, 具名绑定 config section =====
		s = m.section(form.NamedSection, 'config', 'mosdns');
		s.title = _('Package Configuration');
		// 总开关, 对应 UCI 的 mosdns.config.enabled
		// 用 _('Enable') 而非 _('Enabled'): 前端字典里 Enabled 被 base 语言包译成「已启用」,
		// 覆盖了 mosdns 自己的「启用」; Enable 的译文才是「启用」。
		o = s.option(form.Flag, 'enabled', _('Enable'));
		o.default = o.disabled;
		o.rmempty = false;
		// 【DNS 转发】把 dnsmasq 的查询转给 mosdns; 无 configfile 依赖, 放在总开关下面便于快速设置
		o = s.option(
			form.Flag,
			'redirect',
			_('DNS Forward'),
			_('Forward Dnsmasq Domain Name resolution requests to MosDNS')
		);
		o.default = false;
		// 【强制 DNS 劫持】仅 firewall4 环境提供, 依赖上面的 redirect 开启; 紧跟 DNS 转发
		if (L.hasSystemFeature('firewall4')) {
			o = s.option(
				form.Flag,
				'local_dns_redirect',
				_('DNS redirect'),
				_('Force redirect all local DNS queries to MosDNS, a.k.a. DNS Hijacking')
			);
			o.default = false;
			o.depends('redirect', '1');
		}
		// 配置模式下拉框, 对应 UCI mosdns.config.configfile。
		// 固定为 config_custom.yaml: 旧版 /var/etc/mosdns.json 模式已废弃,
		// 依赖该值的 UI 配置项(监听/日志/缓存/TTL/reject_type65 等)已清理;
		// 如需调整这些行为应直接改 /etc/mosdns/config_custom.yaml。
		o = s.option(form.ListValue, 'configfile', _('Config File'));
		o.value('/etc/mosdns/config_custom.yaml', _('Custom Config'));
		o.default = '/etc/mosdns/config_custom.yaml';
		o.rmempty = false;
		// 将 _custom textarea 转成 CodeMirror 编辑器；Map 每次重绘（重置/保存）后
		// 都会重新生成 textarea，需要重新挂载，避免退回白底原生文本框。
		let configeditor = null;
		const mountConfigEditor = () => {
			const textarea = document.getElementById('widget.cbid.mosdns.config._custom');
			if (!textarea || !window.CodeMirror)
				return;
			const next = textarea.nextElementSibling;
			if (next && next.classList.contains('CodeMirror')) {
				configeditor = next.CodeMirror || configeditor;
				return;
			}
			configeditor = CodeMirror.fromTextArea(textarea, {
				autoRefresh: true,
				lineNumbers: true,
				lineWrapping: true,
				lint: true,
				gutters: ['CodeMirror-lint-markers'],
				matchBrackets: true,
				mode: 'text/yaml',
				styleActiveLine: true,
				theme: 'dracula'
			});
		};
		// 【配置编辑器】直接读写 /etc/mosdns/config_custom.yaml;
		// write 时取 CodeMirror 的当前内容, 有变化才写盘并重启 mosdns。
		// 注意: 这里绝不能 window.location.reload() —— write 在 Map.save() 的 parse
		// 阶段执行, 早于 uci.save(), 中途 reload 会打断 UCI 提交, 导致 enabled 等勾选丢失。
		o = s.option(
			form.TextValue,
			'_custom',
			_('Configuration Editor'),
			_(
				"This is the content of the file '/etc/mosdns/config_custom.yaml' from which your MosDNS configuration will be generated. \
   Only accepts configuration content in yaml format."
			)
		);
		o.rows = 25;
		o.depends('configfile', '/etc/mosdns/config_custom.yaml');
		o.cfgvalue = section_id => fs.trimmed('/etc/mosdns/config_custom.yaml');
		o.write = function (section_id, formvalue) {
			if (configeditor) {
				const editorContent = configeditor.getValue();
				if (editorContent === formvalue) {
					return;
				}
				return fs
					.write('/etc/mosdns/config_custom.yaml', editorContent.trim().replace(/\r\n/g, '\n') + '\n')
					.then(i => fs.exec('/etc/init.d/mosdns', ['restart']))
					.catch(e => {
						ui.addTimeLimitedNotification(null, E('p', _('Unable to save contents: %s').format(e.message)), 5000);
					});
			}
		};
		// LuCI 的 Map.reset()/save() 会调用 renderContents() 重绘整个表单，
		// 重绘会替换编辑器节点；在每次重绘后重新挂载 CodeMirror。
		const renderContents = m.renderContents.bind(m);
		m.renderContents = function () {
			const result = renderContents.apply(null, arguments);
			return Promise.resolve(result).then(res => cmReady.then(() => {
				// 首次 renderContents 返回时节点尚未挂入 document，延后到下一轮事件循环再挂载。
				setTimeout(mountConfigEditor, 0);
				return res;
			}));
		};
		return m.render().then(function (node) {
		// NamedSection 在当前 LuCI 版本中没有自动生成独立 class, 显式标记插件配置区,
		// 确保对齐修正只作用于本页的三个胶囊开关；不要覆盖已有节点 id。
		var configNode = node.querySelector('.cbi-section:not(#cbi-mosdns-status)');
		if (configNode)
			configNode.classList.add('mosdns-config-section');
		// Carbon 的胶囊开关自带一个零宽占位伪元素和 flex 间距,
		// 桌面布局下会让开关相对同排输入框右移 8px; 仅在本页移除该占位。
		// 带说明文字的开关沿用主题原生标题列宽（Carbon 210px / Bootstrap 180px），
		// 只把字段容器改为纵向排列，避免写死列宽破坏不同主题的对齐。
		if (!document.getElementById('mosdns-config-align')) {
			document.head.appendChild(E('style', { id: 'mosdns-config-align' }, [
				'@media (min-width: 1025px) {',
				'  .mosdns-config-section .cbi-value-field .cbi-checkbox::before { display: none; }',
				'  .mosdns-config-section .cbi-value-field .cbi-checkbox { gap: 0; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox) { align-items: center; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox) > .cbi-value-field { display: flex; align-items: center; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox + .cbi-value-description) { align-items: flex-start; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox + .cbi-value-description) > .cbi-value-title { padding-top: 6px; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox + .cbi-value-description) > .cbi-value-field { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox + .cbi-value-description) .cbi-checkbox { align-self: flex-start; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox + .cbi-value-description) > .cbi-value-field > .cbi-value-description { align-self: stretch; margin: 0; padding-left: 0; }',
				'  .mosdns-config-section .cbi-value:has(> .cbi-value-field > .cbi-checkbox + .cbi-value-description) > .cbi-value-field > .cbi-value-description::before { display: none; content: none; }',
				'}'
			].join('\n')));
		}
		return node;
	});
}
});
