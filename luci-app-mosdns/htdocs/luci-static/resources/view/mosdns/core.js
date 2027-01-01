// ============================================================================
// MosDNS LuCI 视图脚本 —— 对应一级菜单「内核」(Core)
// 目的: 前后端分离。LuCI 前端只负责展示状态与交互, 内核的下载/校验/备份/
//       替换/删除/回滚全部由后端 rpcd 方法完成。上传走 LuCI 原生 cgi-upload。
// 文件结构:
//   ① require 依赖   ② 后端 RPC 声明   ③ 工具函数(通知/格式化/base64/日志)
//   ④ 状态表格渲染   ⑤ 操作卡片(升级/上传/删除/恢复/备份/删除备份) + 日志
// 后端方法见 /usr/share/rpcd/ucode/luci.mosdns 的 core_* 段。
// ============================================================================
'use strict';
'require rpc';
'require ui';
'require view';
'require view.mosdns.common as common';

// ---------------- 后端 RPC 接口声明 ----------------
// 查询内核状态(版本/架构/大小/运行态/备份/临时空间)
const callCoreInfo = rpc.declare({ object: 'luci.mosdns', method: 'core_info', expect: { '': {} } });
// 上传完成: 后端校验候选内核并后台安装。
// 文件本体由 LuCI 原生 ui.uploadFile 经 cgi-upload 直传到 /tmp/mosdns_core_upload.bin,
// 不再走 ubus 分块(base64)通道。
const callUploadCommit = rpc.declare({
	object: 'luci.mosdns',
	method: 'core_upload_commit',
	params: ['keep_backup'],
	expect: { '': {} }
});
// 在线升级: 后端从 URL 下载(支持裸 ELF / apk / tar.gz)后校验安装
const callCoreUpgrade = rpc.declare({
	object: 'luci.mosdns',
	method: 'core_upgrade',
	params: ['url', 'keep_backup'],
	expect: { '': {} }
});
// 删除内核(停服务 + 可选备份)
const callCoreDelete = rpc.declare({
	object: 'luci.mosdns',
	method: 'core_delete',
	params: ['keep_backup'],
	expect: { '': {} }
});
// 从 /tmp 备份恢复内核
const callCoreRestore = rpc.declare({ object: 'luci.mosdns', method: 'core_restore', expect: { '': {} } });
// 手动备份当前内核 / 删除已有备份
const callCoreBackup = rpc.declare({ object: 'luci.mosdns', method: 'core_backup', expect: { '': {} } });
const callCoreDeleteBackup = rpc.declare({ object: 'luci.mosdns', method: 'core_delete_backup', expect: { '': {} } });
// 轮询安装日志与运行状态
const callCoreLog = rpc.declare({ object: 'luci.mosdns', method: 'core_log', expect: { '': {} } });

// ---------------- 工具函数 ----------------
// 限时通知封装(5 秒自动消失): 共享实现见 view/mosdns/common.js
const notify = common.notify;

function humanSize(bytes) {
	if (!bytes || bytes < 0) return '-';
	if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MiB';
	if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB';
	return bytes + ' B';
}

// 统一的错误结果判定: 后端返回 { success:false, error } 或 { error }
function checkResult(res) {
	if (!res || res.error) throw new Error((res && res.error) || _('Backend did not respond'));
	if (res.success === false) throw new Error(res.error || _('Operation failed'));
	return res;
}

// ---------------- 日志轮询 ----------------
// 操作开始后启动轮询, 直至后端 CORE_LOCK 消失; 结束后刷新状态表格。
// logEls 为接收日志的元素(操作结果弹窗里的日志区)。
let logTimer = null;
// 停止轮询(失败/取消时调用, 避免定时器继续空转)
function stopLogPolling() {
	if (logTimer) { window.clearInterval(logTimer); logTimer = null; }
}
// opts.stopOnIdle=false 用于下载阶段: 此时后端可能还没写锁,
// 不能因为 running=false 就提前结束轮询。
function startLogPolling(logEls, onDone, opts) {
	if (logTimer) window.clearInterval(logTimer);
	const els = Array.isArray(logEls) ? logEls : (logEls ? [logEls] : []);
	const stopOnIdle = !opts || opts.stopOnIdle !== false;
	// onText: 每次拿到日志后回调, 用于根据日志内容切换状态文案(如进入安装阶段)
	const onText = (opts && opts.onText) || null;
	const tick = () => {
		L.resolveDefault(callCoreLog(), {}).then(res => {
			const text = (res && res.log) || '';
			els.forEach(el => {
				el.textContent = text;
				el.scrollTop = el.scrollHeight;
			});
			if (onText) onText(text);
			if (stopOnIdle && res && res.running === false) {
				if (logTimer) { window.clearInterval(logTimer); logTimer = null; }
				// 把最终日志交给 onDone, 便于调用方判断本次操作是成功还是失败
				if (onDone) onDone(text);
			}
		}).catch(() => {});
	};
	tick();
	logTimer = window.setInterval(tick, 1000);
}

// ============================================================================
// 页面主体
// ============================================================================
return view.extend({
	// 本页不读写 UCI, 内核操作全是 RPC; 去掉 LuCI 基类默认渲染的
	// 保存并应用 / 保存 / 重置 按钮栏(与 statistics.js、logs.js 一致)。
	handleSaveApply: null,
	handleSave: null,
	handleReset: null,

	load() {
		return Promise.all([L.resolveDefault(callCoreInfo(), null)]);
	},

	render(data) {
		if (!document.getElementById('mosdns-core-theme')) {
			document.head.appendChild(E('link', {
				id: 'mosdns-core-theme',
				rel: 'stylesheet',
				href: L.resource('view/mosdns/core.css')
			}));
		}
		const info = (data[0] && data[0].core) || {};

		// ===== 状态区: 手写 DOM 表格 =====
		// 不能用 form.TableSection: 它按 UCI section 类型取行(cfgsections()),
		// 本页没有 corestatus 类型的 UCI 段, 于是 tbody 只会渲染一个几乎不可见的
		// 占位行, 页面表现为「只有标题、没有任何数据」。这里直接建表, 不依赖 UCI。
		const cellEls = {};
		// 三个二元状态区分: 正常绿字, 异常红字。
		// 与 basic.js 核心状态保持一致, 使用 CSS 关键字而非主题变量,
		// 避免 Argon 等主题未定义 --success-color-high / --error-color-high 时颜色失效。
		const statusKeys = ['_installed', '_running', '_backup'];
		const OK_COLOR = 'green';
		const BAD_COLOR = 'red';
		const cellInput = (key, value, ok) => {
			const el = E('input', {
				'type': 'text',
				'readonly': '',
				'style': 'width:100%;padding:0;border:unset;background:transparent;text-align:center;' +
					'font-weight:bold;font-size:inherit' +
					(statusKeys.indexOf(key) >= 0 ? ';color:' + (ok ? OK_COLOR : BAD_COLOR) : '')
			});
			el.value = value;
			cellEls[key] = el;
			return el;
		};

		const defs = [
			['_version', _('Core Binary Version'), info.version || '-'],
			['_arch', _('System Architecture'), (info.arch || '-') + (info.machine ? ' / ' + info.machine : '')],
			['_size', _('Core Size'), humanSize(info.size)],
			['_installed', _('Installed'), info.installed ? _('Yes (installed)') : _('No (not installed)'), !!info.installed],
			['_running', _('Running Status'), info.running ? _('Running') : _('Not Running'), !!info.running],
			['_backup', _('Core Backup'), info.backup ? _('Available') : _('Not available'), !!info.backup],
			['_space', _('Temporary Space'), info.tmp_free_kb ? humanSize(info.tmp_free_kb * 1024) : '-']
		];

		const statusSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Overview')),
			E('div', { 'class': 'cbi-tblsection', 'style': 'overflow-x:auto' },
				E('table', { 'class': 'table cbi-section-table' }, [
					E('thead', { 'class': 'thead cbi-section-thead' },
						E('tr', { 'class': 'tr cbi-section-table-titles' },
							defs.map(d => E('th', {
								'class': 'th cbi-section-table-cell',
								'style': 'text-align:center;white-space:nowrap'
							}, d[1])))),
					E('tbody', { 'class': 'tbody cbi-section-tbody' },
						E('tr', { 'class': 'tr cbi-section-table-row' },
							defs.map(d => E('td', {
								'class': 'td cbi-section-table-cell',
								// 架构列内容较长(aarch64_cortex-a53 / aarch64), 单独加宽避免截断
								'style': 'text-align:center;white-space:nowrap;min-width:' + (d[0] === '_arch' ? '240px' : '90px')
							}, cellInput(d[0], d[2], d[3])))))
				]))
		]);

		// 操作按钮的引用: 在下方创建, 状态刷新时同步可用性
		let delBtnRef = null;
		let rstBtnRef = null;
		let bakBtnRef = null;
		let delBakBtnRef = null;

		// 刷新状态区: 重新拉 core_info, 原地改写只读 input 的值
		const refreshStatus = () => L.resolveDefault(callCoreInfo(), null).then(res => {
			const c = (res && res.core) || {};
			const vals = {
				'_version': c.version || '-',
				'_arch': (c.arch || '-') + (c.machine ? ' / ' + c.machine : ''),
				'_size': humanSize(c.size),
				'_installed': c.installed ? _('Yes (installed)') : _('No (not installed)'),
				'_running': c.running ? _('Running') : _('Not Running'),
				'_backup': c.backup ? _('Available') : _('Not available'),
				'_space': c.tmp_free_kb ? humanSize(c.tmp_free_kb * 1024) : '-'
			};
			const okFlags = {
				'_installed': !!c.installed,
				'_running': !!c.running,
				'_backup': !!c.backup
			};
			Object.keys(vals).forEach(k => {
				if (!cellEls[k]) return;
				cellEls[k].value = vals[k];
				if (statusKeys.indexOf(k) >= 0)
					cellEls[k].style.color = okFlags[k] ? OK_COLOR : BAD_COLOR;
			});
			// 没有内核时不允许删除/备份; 没有备份时不允许恢复/删除备份
			if (delBtnRef) delBtnRef.disabled = !c.installed;
			if (rstBtnRef) rstBtnRef.disabled = !c.backup;
			if (bakBtnRef) bakBtnRef.disabled = !c.installed;
			if (delBakBtnRef) delBakBtnRef.disabled = !c.backup;
		});

		// ---------- 操作区: 单一卡片 ----------
		// 升级 / 上传 / 删除整合到一个模块, 按钮排成一行; URL 与文件选择放在
		// 模态弹窗里, 保持页面紧凑(参考 Oxidns 的操作区布局)。
		const wrap = E('div', { 'class': 'cbi-section', 'style': 'margin-top:16px' });

		// 模态弹窗底部按钮行: 取消 + 主操作。
		// 注意: 本版 LuCI 的 ui.showModal(title, children, ...classes) 第三个参数是
		// 弹窗 CSS 类, 不是页脚按钮。按钮必须作为 children 的一部分放在 .right 容器里,
		// 否则会被当成 classList 参数而抛异常, 表现为点击按钮毫无反应。
		// cancelClass 仅在需要强调某个操作时传入(如上传确认框: 取消红、确认绿);
		// colored=true 时 okClass 补内联背景/文字色——本版 LuCI 的 negative/positive
		// 类只改边框色, 默认仍是渐变灰底; 取消键强调时复用 .mosdns-danger-btn,
		// 与「删除内核」按钮同色(含 hover)。删除确认框只给确认键上红色。
		// 间距与 LuCI 原生上传弹窗一致: .right 靠右 + 两个 inline-block 按钮之间
		// 放一个普通空格文本节点, 不额外用 flex gap。
		const modalButtons = (okLabel, okClass, okFn, cancelClass, colored) => {
			// 强调取消按钮时复用 .mosdns-danger-btn, 与「删除内核」按钮保持同色(含 hover)
			const dangerCancel = colored && cancelClass === 'cbi-button-negative';
			const okStyle = colored
				? (okClass === 'cbi-button-danger'
					? ''
					: okClass === 'cbi-button-negative'
						? 'background:#d9534f;color:var(--mosdns-on-accent);border-color:#c9302c'
						: okClass === 'cbi-button-positive'
							? 'background:#5cb85c;color:var(--mosdns-on-accent);border-color:#449d44'
							: okClass === 'cbi-button-apply'
								? 'background:var(--mosdns-action-success);color:var(--mosdns-on-accent);border-color:var(--mosdns-action-success)'
								: '')
				: '';
			return E('div', {
				'class': 'right',
				'style': 'margin-top:14px'
			}, [
				E('button', {
					'class': cancelClass ? 'cbi-button ' + cancelClass + (dangerCancel ? ' mosdns-danger-btn' : '') : 'cbi-button',
					'click': ui.hideModal
				}, _('Cancel')),
				' ',
				E('button', {
					'class': 'cbi-button ' + (okClass || 'cbi-button-positive') +
						(okClass === 'cbi-button-danger' ? ' mosdns-danger-btn' : ''),
					'style': okStyle,
					'click': okFn
				}, okLabel)
			]);
		};

		// 操作结果弹窗: 确认后弹出, 显示后端逐步输出的安装日志(黑底终端风格),
		// 执行期间「关闭」禁用, 完成后放开。参考 Oxidns 的内核操作结果窗口。
		const modalStatusEl = E('p', { 'class': 'cbi-modal-descr' }, _('Installing core, please wait...'));
		const modalLogEl = E('pre', {
			'style': 'background:var(--mosdns-terminal-bg);color:var(--mosdns-terminal-fg);padding:10px;border-radius:6px;' +
				'max-height:50vh;overflow:auto;white-space:pre-wrap;word-break:break-word;' +
				'font-family:monospace;font-size:12px;line-height:1.5;min-height:120px;margin:8px 0'
		}, _('Performing core operation...'));
		const modalCloseBtn = E('button', { 'class': 'cbi-button' }, _('Close'));
		modalCloseBtn.onclick = () => ui.hideModal();
		const showOpModal = (busyText) => {
			// 上传/升级沿用「正在安装内核」; 删除等通用操作传入中性文案。
			modalStatusEl.textContent = busyText || _('Installing core, please wait...');
			modalLogEl.textContent = _('Performing core operation...');
			modalCloseBtn.disabled = true;
			ui.showModal(_('Core Operations'), [
				modalStatusEl,
				E('h4', {}, _('Command Output')),
				modalLogEl,
				E('div', { 'class': 'right', 'style': 'margin-top:14px' }, [modalCloseBtn])
			]);
		};

		// --- 在线升级: 弹窗内输入下载地址 ---
		const upgIn = E('input', {
			'type': 'text',
			'class': 'cbi-input-text',
			'style': 'width:100%',
			'placeholder': _('https://.../mosdns-mipsel_24kc or .apk / .tar.gz')
		});
		const doUpgrade = () => {
			const url = (upgIn.value || '').trim();
			if (!/^https?:\/\//.test(url)) {
				notify(_('Please enter a valid http(s) download URL'), 'error');
				return;
			}
			ui.hideModal();
			upgBtn.disabled = true;
			showOpModal(_('Downloading core...'));
			// 后端只做「建锁 + 拉起后台脚本 + 立即返回」, 下载/解包/安装都在后台跑,
			// 日志靠下面每秒一次的轮询逐条刷出来(之前后端同步下载, 单线程 rpcd 会把
			// 轮询请求一起堵住, 结果日志要等全部结束才一次性显示)。
			L.resolveDefault(callCoreUpgrade(url, true), {})
				.then(checkResult)
				.then(() => {
					startLogPolling(modalLogEl, text => {
						// 后端把失败原因写在日志里, 结束后按关键字判断本次操作成败
						const failed = /失败|中止|中断|出错/.test(text || '');
						modalStatusEl.textContent = failed ? _('Core operation failed') : _('Core operation completed.');
						modalCloseBtn.disabled = false;
						upgBtn.disabled = false;
						refreshStatus();
					}, {
						// 日志进入安装阶段时同步切换状态文案
						onText: text => {
							if (modalCloseBtn.disabled && (text || '').indexOf('开始安装内核') >= 0)
								modalStatusEl.textContent = _('Installing core, please wait...');
						}
					});
				})
				.catch(e => {
					stopLogPolling();
					// 地址无效/已有内核操作在跑等前置错误由 RPC 直接返回
					const msg = (e && e.message) || _('Operation failed');
					modalStatusEl.textContent = _('Core operation failed');
					modalLogEl.textContent = msg;
					modalCloseBtn.disabled = false;
					upgBtn.disabled = false;
					refreshStatus();
				});
		};
		const upgBtn = E('button', {
			'class': 'cbi-button cbi-button-apply',
			'style': 'background:var(--mosdns-action-success);border-color:var(--mosdns-action-success);color:var(--mosdns-on-accent)',
			'click': () => {
				upgIn.value = '';
				ui.showModal(_('Update Core'), [
					E('p', { 'class': 'cbi-modal-descr' },
						_('Enter the MosDNS core download URL (bare ELF / apk / tar.gz). Architecture and executability are verified before updating; the previous core is restored automatically on failure.')),
					E('div', { 'style': 'margin-top:8px' }, upgIn),
					modalButtons(_('Download and Install'), 'cbi-button-apply', doUpgrade, null, true)
				]);
				upgIn.focus();
			}
		}, _('Online Update'));

		// --- 上传内核: 原生上传弹窗 -> 确认弹窗 -> 结果日志弹窗 ---
		// 1) ui.uploadFile 原生弹窗把文件直传到后端临时路径;
		// 2) 上传完成后先弹确认框, 用户点「确认」才真正执行安装;
		// 3) 执行期间弹出独立的结果窗口, 实时显示后端逐步输出(黑底终端风格)。
		const CORE_TMP_PATH = '/tmp/mosdns_core_upload.bin';

		const doInstallUploaded = () => {
			ui.hideModal();
			uplBtn.disabled = true;
			showOpModal();
			L.resolveDefault(callUploadCommit(true), {})
				.then(checkResult)
				.then(() => {
					notify(_('Upload complete, starting verification and installation'), 'info');
					startLogPolling(modalLogEl, () => {
						modalStatusEl.textContent = _('Core operation completed.');
						modalCloseBtn.disabled = false;
						uplBtn.disabled = false;
						refreshStatus();
					});
				})
				.catch(e => {
					// 校验阶段就失败时后端不写锁也不写日志, 直接把错误显示在结果窗里
					const msg = (e && e.message) || _('Operation failed');
					modalStatusEl.textContent = _('Core operation failed');
					modalLogEl.textContent = msg;
					modalCloseBtn.disabled = false;
					uplBtn.disabled = false;
					refreshStatus();
				});
		};

		const uplBtn = E('button', {
			'class': 'cbi-button cbi-button-action',
			'style': 'background:var(--mosdns-action-primary);color:var(--mosdns-on-accent);border-color:var(--mosdns-action-primary)',
			'click': () => {
				if (typeof ui.uploadFile !== 'function') {
					notify(_('This LuCI version does not support the built-in upload widget'), 'error');
					return;
				}
				uplBtn.disabled = true;
				ui.uploadFile(CORE_TMP_PATH, null)
					.then(() => {
						ui.showModal(_('Upload Core'), [
							E('p', { 'class': 'cbi-modal-descr' },
								_('Core file uploaded. Click Confirm to verify and install.')),
							E('p', { 'class': 'cbi-modal-descr', 'style': 'margin-top:6px' },
								_('The current core is backed up automatically before updating; changes are rolled back on failure.')),
							modalButtons(_('Confirm'), 'cbi-button-apply', doInstallUploaded, 'cbi-button-negative', true)
						]);
					})
					.catch(e => {
						// 用户在原生弹窗里点「取消」时, ui.uploadFile 会以
						// 'Upload has been cancelled' 拒绝, 这属于正常操作, 不提示失败。
						const msg = (e && e.message) || '';
						if (/cancel|取消/i.test(msg)) return;
						notify(_('Upload failed: %s').format(msg), 'error');
					})
					.finally(() => { uplBtn.disabled = false; });
			}
		}, _('Upload Core'));

		// --- 删除 / 恢复 ---
		// 删除是危险操作, 与在线升级/上传一致改用模态弹窗确认, 不再行内二次点击。
		// 确认后与上传一样弹出独立结果窗, 实时显示后端记录信息。
		const delBtn = E('button', {
			'class': 'cbi-button cbi-button-negative mosdns-danger-btn'
		}, _('Delete Core'));
		const rstBtn = E('button', {
			'class': 'cbi-button',
			'style': 'background:#333;color:var(--mosdns-on-accent);border-color:#000'
		}, _('Restore Backup'));
		// 初始状态: 无内核禁用删除, 无备份禁用恢复; 后续 refreshStatus 重新同步
		delBtnRef = delBtn;
		rstBtnRef = rstBtn;
		delBtn.disabled = !info.installed;
		rstBtn.disabled = !info.backup;
		// 删除前的备份开关: 默认勾选, 由弹窗里的勾选框决定传给后端的 keep_backup
		const delKeepCb = E('input', { 'type': 'checkbox', 'id': 'mosdns_core_del_backup', 'checked': 'checked' });
		const doDelete = () => {
			const keep = !!delKeepCb.checked;
			ui.hideModal();
			delBtn.disabled = true;
			showOpModal(_('Performing core operation...'));
			L.resolveDefault(callCoreDelete(keep), {})
				.then(checkResult)
				.then(() => {
					notify(_('Core deleted'), 'info');
					startLogPolling(modalLogEl, () => {
						modalStatusEl.textContent = _('Core operation completed.');
						modalCloseBtn.disabled = false;
						refreshStatus();
					});
				})
				.catch(e => {
					// 后端在写日志前就失败时, 直接把错误显示在结果窗里
					const msg = (e && e.message) || _('Operation failed');
					modalStatusEl.textContent = _('Core operation failed');
					modalLogEl.textContent = msg;
					modalCloseBtn.disabled = false;
					refreshStatus();
				});
		};
		delBtn.onclick = () => {
			delKeepCb.checked = true; // 每次打开弹窗都恢复默认勾选
			ui.showModal(_('Delete MosDNS Core'), [
				E('p', { 'class': 'cbi-modal-descr' },
					_('Stop the MosDNS service and remove the core binary (path: %s).').format(info.bin || '/usr/bin/mosdns')),
				E('p', { 'class': 'cbi-modal-descr', 'style': 'margin-top:6px' },
					_('You can upgrade online or re-upload the core later')),
				E('label', { 'style': 'display:inline-flex;gap:6px;align-items:center;margin-top:12px' }, [
					delKeepCb, _('Back up the current MosDNS core before deleting')
				]),
				modalButtons(_('Confirm'), 'cbi-button-danger', doDelete, null, true)
			]);
		};
		// 恢复备份也要先确认, 确认后复用同一个结果窗显示执行日志。
		const doRestore = () => {
			ui.hideModal();
			rstBtn.disabled = true;
			showOpModal(_('Performing core operation...'));
			L.resolveDefault(callCoreRestore(), {})
				.then(checkResult)
				.then(() => {
					notify(_('Restoring core from backup'), 'info');
					startLogPolling(modalLogEl, () => {
						modalStatusEl.textContent = _('Core operation completed.');
						modalCloseBtn.disabled = false;
						refreshStatus();
					});
				})
				.catch(e => {
					// 没有备份或校验失败时后端不会写锁, 直接把错误显示在结果窗里
					const msg = (e && e.message) || _('Operation failed');
					modalStatusEl.textContent = _('Core operation failed');
					modalLogEl.textContent = msg;
					modalCloseBtn.disabled = false;
					refreshStatus();
				});
		};
		rstBtn.onclick = () => {
			ui.showModal(_('Restore Backup'), [
				E('p', { 'class': 'cbi-modal-descr' },
					_('Restore the core from /tmp/mosdns_core_backup, overwrite the current core, and restart the MosDNS service.')),
				E('p', { 'class': 'cbi-modal-descr', 'style': 'margin-top:6px' },
					_('DNS service will be briefly interrupted during restoration.')),
				modalButtons(_('Confirm'), 'cbi-button-apply', doRestore, null, true)
			]);
		};

		// --- 备份内核 / 删除备份 ---
		// 备份会先校验当前内核, 通过后覆盖 /tmp/mosdns_core_backup; 先确认再执行, 结果在独立窗口输出。
		const bakBtn = E('button', { 'class': 'cbi-button cbi-button-positive' }, _('Back Up Core'));
		bakBtnRef = bakBtn;
		bakBtn.disabled = !info.installed;
		const doBackup = () => {
			bakBtn.disabled = true;
			showOpModal(_('Performing core operation...'));
			L.resolveDefault(callCoreBackup(), {})
				.then(checkResult)
				.then(() => {
					startLogPolling(modalLogEl, () => {
						modalStatusEl.textContent = _('Core operation completed.');
						modalCloseBtn.disabled = false;
						refreshStatus();
					});
				})
				.catch(e => {
					const msg = (e && e.message) || _('Operation failed');
					modalStatusEl.textContent = _('Core operation failed');
					modalLogEl.textContent = msg;
					modalCloseBtn.disabled = false;
					refreshStatus();
				});
		};
		bakBtn.onclick = () => {
			ui.showModal(_('Back Up Core'), [
				E('p', { 'class': 'cbi-modal-descr' },
					_('Verify the current core, then back it up to /tmp/mosdns_core_backup, overwriting any existing backup.')),
				E('p', { 'class': 'cbi-modal-descr', 'style': 'margin-top:6px' },
					_('An existing backup will not be overwritten if verification fails.')),
				modalButtons(_('Confirm'), 'cbi-button-apply', doBackup, null, true)
			]);
		};

		// 删除备份是不可逆操作, 先确认再执行, 结果同样在独立窗口输出。
		const delBakBtn = E('button', { 'class': 'cbi-button cbi-button-negative' }, _('Delete Backup'));
		delBakBtnRef = delBakBtn;
		delBakBtn.disabled = !info.backup;
		const doDeleteBackup = () => {
			ui.hideModal();
			delBakBtn.disabled = true;
			showOpModal(_('Performing core operation...'));
			L.resolveDefault(callCoreDeleteBackup(), {})
				.then(checkResult)
				.then(() => {
					startLogPolling(modalLogEl, () => {
						modalStatusEl.textContent = _('Core operation completed.');
						modalCloseBtn.disabled = false;
						refreshStatus();
					});
				})
				.catch(e => {
					const msg = (e && e.message) || _('Operation failed');
					modalStatusEl.textContent = _('Core operation failed');
					modalLogEl.textContent = msg;
					modalCloseBtn.disabled = false;
					refreshStatus();
				});
		};
		delBakBtn.onclick = () => {
			ui.showModal(_('Delete Backup'), [
				E('p', { 'class': 'cbi-modal-descr' },
					_('Delete the backup file /tmp/mosdns_core_backup.')),
				E('p', { 'class': 'cbi-modal-descr', 'style': 'margin-top:6px' },
					_('After deletion, "Restore Backup" will be unavailable unless you back up the core again.')),
				modalButtons(_('Confirm'), 'cbi-button-danger', doDeleteBackup, null, true)
			]);
		};

		// 操作卡片: 标题与「概览」一致放在卡片外(cbi-section 直接子级), 卡片内只放描述 + 一行按钮
		// (升级 / 上传 / 删除 / 恢复 / 备份 / 删除备份)。
		wrap.appendChild(E('h3', {}, _('Operation')));
		wrap.appendChild(E('div', { 'class': 'cbi-section-node mosdns-core-actions' }, [
			E('p', { 'class': 'cbi-section-descr' },
				_('LuCI can update the MosDNS core package online (bare ELF / apk / tar.gz), or upload a local MosDNS binary.'),
				E('br'),
				_('The current core is backed up automatically before updating; changes are rolled back on failure.')),
			E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;margin-top:14px' }, [upgBtn, uplBtn, delBtn, rstBtn, bakBtn, delBakBtn])
		]));

		// 页面根节点: 标题 + 描述 + 状态表 + 功能卡片
		// 返回 Promise 与 basic.js 的 m.render() 保持一致, 兼容 LuCI 的调用方式
		return Promise.resolve(E('div', { 'class': 'cbi-map' }, [
			E('style', {}, [
				'.mosdns-danger-btn { background: var(--mosdns-action-danger) !important; color: var(--mosdns-on-accent) !important; border: 1px solid var(--mosdns-action-danger) !important; }',
				'.mosdns-danger-btn:hover { background: var(--mosdns-action-danger-hover) !important; color: var(--mosdns-on-accent) !important; border-color: var(--mosdns-action-danger-hover) !important; }'
			].join('\n')),
			E('h2', { 'name': 'content' }, _('MosDNS Core')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Manage the MosDNS core binary: online or local upload updates, deletion, and backup.')),
			statusSection,
			wrap
		]));
	}
});
