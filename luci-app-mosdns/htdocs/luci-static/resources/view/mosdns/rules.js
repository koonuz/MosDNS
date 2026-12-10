'use strict';

'require form';
'require fs';
'require ui';
'require view';

/*
 * MosDNS 规则页
 *
 * 这个页面本质上是一个「多标签页文本文件编辑器」：
 *   - 每个标签页对应 /etc/mosdns/rule/ 下的一个规则文件；
 *   - 页面内容就是该文件的文本；
 *   - 保存时写回对应文件，删除时清空对应文件。
 *
 * 规则文件由 config_custom.yaml 里的 include/loader 引用，
 * 修改文件后需要重启 mosdns 才会被核心重新读取。
 */
return view.extend({
	render: function () {
		// 页面标题与说明。这里沿用历史文案，避免破坏翻译条目。
		var m = new form.Map(
			'mosdns',
			_('Rule Settings'),
			_("The list of rules only apply to 'Default Config' profiles.")
		);

		// 规则页使用匿名 TypedSection：只借用 UCI section 容器，
		// 真正编辑的内容不是 UCI 选项，而是下面这些规则文件。
		var s = m.section(form.TypedSection, 'mosdns');
		s.anonymous = true;
		s.sortable = true;

		// 把 v2 学习文件里的 unix 秒转成可读日期（浏览器本地时区）。
		var formatLearnDate = function (ts) {
			var n = Number(ts);
			if (!n || !isFinite(n)) return '-';
			var d = new Date(n * 1000);
			if (isNaN(d.getTime())) return '-';
			var pad = function (x) { return x < 10 ? '0' + x : '' + x; };
			return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
				' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
		};

		// 文件读写失败时统一在这里提示，避免每个回调重复写代码。
		var handleSaveError = function (e) {
			ui.addNotification(null, E('p', _('Unable to save contents: %s').format(e.message)));
		};

		// 规则说明统一用红色提示，提醒用户这些规则会影响解析结果。
		var red = function (text) {
			return '<font color="red">' + text + '</font>';
		};

		/*
		 * 规则元数据：
		 *   name  - tab 的内部标识，同时作为 UCI 选项名前缀（_whitelist 等）
		 *   title - tab 标题
		 *   file  - 实际读写的规则文件路径
		 *   desc  - tab 内显示的说明文字
		 *
		 * 新增一种规则文件时，只需要在这里追加一项，
		 * 下面的循环会自动生成对应的 tab 与编辑框。
		 */
		var rules = [
			{
				name: 'whitelist',
				title: _('White Lists'),
				file: '/etc/mosdns/rule/whitelist.txt',
				desc: red(_('此列表中的域名会始终使用 本地DNS / 国内DNS 进行解析。支持 full:, domain:, keyword:, regexp: 等规则格式；'))
			},
			{
				name: 'greylist',
				title: _('Grey Lists'),
				file: '/etc/mosdns/rule/greylist.txt',
				desc: red(_('此列表中的域名会始终使用 远端DNS / 国外DNS 进行解析。支持 full:, domain:, keyword:, regexp: 等规则格式；'))
			},
			{
				name: 'blocklist',
				title: _('Block Lists'),
				file: '/etc/mosdns/rule/blocklist.txt',
				desc: red(_('此列表中的域名会被DNS屏蔽解析。支持 full:, domain:, keyword:, regexp: 等规则格式。'))
			},
			{
				name: 'hostslist',
				title: _('Hosts'),
				file: '/etc/mosdns/rule/hosts.txt',
				desc: red(_('此列表规则仅支持：域名在前、IP在后，支持一行多个IP，支持IPv6，如：dns.google 8.8.8.8 8.8.4.4 2001:4860:4860::8888'))
			},
			{
				name: 'localptrlist',
				title: _('PTR 列表'),
				file: '/etc/mosdns/rule/ptr_list.txt',
				desc: red(_('此列表中为PTR请求记录（反向 DNS 查询），一般是：.in-addr.arpa 、.ip6.arpa 、*.arpa ，支持 full:, domain: 等规则格式'))
			},
			{
				name: 'autolearndirect',
				// 中文直写 msgid: 设备上的 lmo 翻译文件不一定包含新条目,
				// 中文 msgid 无翻译时回退显示自身, 中英文界面都能正常显示。
				title: _('自动学习【直连解析】'),
				file: '/etc/mosdns/rule/autolearn_direct.txt',
				learnDates: true,
				desc: red(_('由 MosDNS 自动维护（query_set）：走直连解析的域名会被核心自动记录到这里，每行显示「域名 / 首次学习 / 最后确认 / 命中次数」。此表只读（防止格式化文本写回破坏记录）。TTL 在 config_custom.yaml 该 query_set 的 args 下加 ttl: 秒数（0=永不过期；需含 TTL 补丁的内核并重启 MosDNS）；清空请删除对应 .txt 文件后重启 MosDNS。'))
			},
			{
				name: 'autolearnremote',
				title: _('自动学习【远端解析】'),
				file: '/etc/mosdns/rule/autolearn_remote.txt',
				learnDates: true,
				desc: red(_('由 MosDNS 自动维护（query_set）：走远端解析的域名会被核心自动记录到这里，每行显示「域名 / 首次学习 / 最后确认 / 命中次数」。此表只读（防止格式化文本写回破坏记录）。TTL 在 config_custom.yaml 该 query_set 的 args 下加 ttl: 秒数（0=永不过期；需含 TTL 补丁的内核并重启 MosDNS）；清空请删除对应 .txt 文件后重启 MosDNS。'))
			},
			{
				name: 'ddnslist',
				title: _('DDNS Lists'),
				file: '/etc/mosdns/rule/ddnslist.txt',
				desc: red(_('此列表中的域名适合动态域名解析场景，支持 full:, domain: 等规则格式，建议解析结果不进入缓存。'))
			},
			{
				name: 'redirectlist',
				title: _('Redirect'),
				file: '/etc/mosdns/rule/redirect.txt',
				desc: red(_('填写格式：< 域名 >  < IP / 域名 >。例如：example.com 1.2.3.4 或 example.com test.com。支持 full:, domain: 等规则格式'))
			}
		];

		// 按元数据批量创建 tab 和 textarea。
		rules.forEach(function (rule) {
			s.tab(rule.name, rule.title);

			var o = s.taboption(
				rule.name,
				form.TextValue,
				'_' + rule.name,
				null,
				rule.desc
			);
			o.rows = 25;

			// 读取：文件不存在或不可读时显示空内容，不让整页报错。
			// 自动学习 tab 把 v2 的 domain|first|last|hits 转成可读日期，且只读。
			// 三段旧格式（尚无 hits）也继续兼容。
			o.cfgvalue = function () {
				return fs.trimmed(rule.file).then(function (content) {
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

			// 自动学习 tab 只读：避免把格式化后的日期文本写回破坏 v2 格式。
			if (rule.learnDates)
				o.readonly = true;

			// 保存：内容没变化就不写盘；有内容则统一转成 Unix 换行并以单个换行结尾；
			// 清空文本框时写入空文件，而不是留下空白行。
			o.write = function (section_id, formvalue) {
				// 自动学习 tab 只读，永不写回，避免格式化文本破坏 v2 记录。
				if (rule.learnDates)
					return;
				return this.cfgvalue(section_id).then(function (value) {
					if (value === formvalue)
						return;

					var content = (formvalue && formvalue.trim())
						? formvalue.trim().replace(/\r\n/g, '\n') + '\n'
						: '';

					return fs.write(rule.file, content).catch(handleSaveError);
				});
			};

			// 删除：清空对应规则文件，不删除文件本身。
			o.remove = function () {
				return fs.write(rule.file, '').catch(handleSaveError);
			};
		});

		return m.render();
	},

	// 「保存并应用」除了保存表单，还刷新页面，让用户立刻看到磁盘上的最新内容。
	handleSaveApply: function (ev) {
		return this.handleSave(ev).then(function () {
			window.location.reload();
		});
	},

	// 规则页不支持「重置为默认值」，禁用 LuCI 默认的 Reset 按钮。
	handleReset: null
});
