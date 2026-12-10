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
// 检查核心更新 / 读取更新日志(状态区「检查更新」「更新日志」按钮)
const callStartUpdate = rpc.declare({ object: 'luci.mosdns', method: 'start_update' });
const callGetUpdateLog = rpc.declare({ object: 'luci.mosdns', method: 'get_update_log', expect: { '': {} } });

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
		element.value = isRunning ? _('运行中') : _('未运行');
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
			notify(_('mosdns 已%s,新配置已生效').format(label));
		})
		.catch(e => {
			if (btn) btn.disabled = false;
			notify(_('操作失败: %s').format(e.message), 'error');
		});
}
// 刷新缓存: 调后端 flush_cache(经 mosdns API 清空 cache 插件), 不动进程
function doFlushCache(btn) {
	if (btn) btn.disabled = true;
	return L.resolveDefault(callFlushCache(), {})
		.then(res => {
			if (btn) btn.disabled = false;
			if (res && res.success === false) {
				notify(res.error || _('刷新缓存失败'), 'error');
				return;
			}
			notify(_('缓存已刷新'));
		})
		.catch(e => {
			if (btn) btn.disabled = false;
			notify(_('刷新缓存失败: %s').format(e.message), 'error');
		});
}
// 检查核心更新: 启动后台更新脚本, 仅提示不自动重启(需用户自行决定何时重启)
function doUpdate(btn) {
	if (btn) btn.disabled = true;
	return L.resolveDefault(callStartUpdate(), {})
		.then(res => {
			if (btn) btn.disabled = false;
			if (res && (res.success === false || res.error)) {
				notify(res.error || _('检查更新失败'), 'error');
				return;
			}
			notify(_('已开始后台检查更新, 可点「更新日志」查看进度'), 'info');
		})
		.catch(e => {
			if (btn) btn.disabled = false;
			notify(_('检查更新失败: %s').format(e.message), 'error');
		});
}
// 显示核心更新日志
function showUpdateLog() {
	return L.resolveDefault(callGetUpdateLog(), {})
		.then(res => {
			ui.showModal(
				_('更新日志'),
				E('pre', { style: 'background:#1e1e28;color:#ccc;padding:10px;border-radius:6px;max-height:320px;overflow:auto;white-space:pre-wrap' },
					(res && res.log) || _('暂无更新日志'))
			);
		})
		.catch(e => notify(_('读取更新日志失败: %s').format(e.message), 'error'));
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
			_('MosDNS') + ' ' + version,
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
		s = m.section(form.TableSection, 'status', _('状态'));
		s.anonymous = true;

		o = s.option(form.Value, '_app_version', _('插件版本'));
		o.readonly = true;
		o.load = () => pluginVersion;
		o.write = () => {};

		o = s.option(form.Value, '_core_version', _('核心版本'));
		o.readonly = true;
		o.load = () => version || '-';
		o.write = () => {};

		o = s.option(form.DummyValue, '_core_status', _('核心状态'));
		o.cfgvalue = () => renderStatus(running);
		// 运行状态轮询: 原地更新 input, 不重建表格
		poll.add(() =>
			getServiceStatus().then(r => updateStatus(document.getElementById('core_status'), r))
		);

		o = s.option(form.Button, '_flush_cache');
		o.inputstyle = 'action';
		o.inputtitle = _('刷新缓存');
		o.onclick = ev => doFlushCache(ev && ev.currentTarget);

		o = s.option(form.Button, '_restart');
		o.inputstyle = 'negative';
		o.inputtitle = _('重启服务');
		o.onclick = ev => serviceAction(ev && ev.currentTarget, 'restart', _('重启'));

		o = s.option(form.Button, '_check_update');
		o.inputstyle = 'positive';
		o.inputtitle = _('检查更新');
		o.onclick = ev => doUpdate(ev && ev.currentTarget);

		o = s.option(form.Button, '_update_log');
		o.inputtitle = _('更新日志');
		o.onclick = () => showUpdateLog();

		loadCodeMirrorResources();

		// ===== 插件配置区: 保留原有全部配置项, 具名绑定 config section =====
		s = m.section(form.NamedSection, 'config', 'mosdns');
		s.title = _('插件配置');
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
		// 延迟 600ms 后把 _custom textarea 转成 CodeMirror 编辑器(等 LuCI 渲染完 DOM)
		let configeditor = null;
		setTimeout(() => {
			const textarea = document.getElementById('widget.cbid.mosdns.config._custom');
			if (textarea) {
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
			}
		}, 600);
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
		return m.render();
	}
});
