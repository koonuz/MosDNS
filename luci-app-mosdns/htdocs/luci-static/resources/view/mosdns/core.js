// ============================================================================
// MosDNS LuCI 视图脚本 —— 对应一级菜单「内核」(Core)
// 目的: 前后端分离。LuCI 前端只负责展示状态、选文件、分块上传与进度,
//       内核的下载/校验/备份/替换/删除/回滚全部由后端 rpcd 方法完成。
// 文件结构:
//   ① require 依赖   ② 后端 RPC 声明   ③ 工具函数(通知/格式化/base64/日志)
//   ④ 状态表格渲染   ⑤ 操作卡片(升级/上传/删除整合, URL 与文件在弹窗内) + 日志
// 后端方法见 /usr/share/rpcd/ucode/luci.mosdns 的 core_* 段。
// ============================================================================
'use strict';
'require rpc';
'require ui';
'require view';

// ---------------- 后端 RPC 接口声明 ----------------
// 查询内核状态(版本/架构/大小/运行态/备份/临时空间)与后端允许的分块大小
const callCoreInfo = rpc.declare({ object: 'luci.mosdns', method: 'core_info', expect: { '': {} } });
// 分块上传: data 为 base64, offset 为原文件内偏移, final 标记最后一块
const callUploadChunk = rpc.declare({
	object: 'luci.mosdns',
	method: 'core_upload_chunk',
	params: ['data', 'offset', 'final', 'name'],
	expect: { '': {} }
});
// 上传完成: 后端校验候选内核并后台安装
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
// 轮询安装日志与运行状态
const callCoreLog = rpc.declare({ object: 'luci.mosdns', method: 'core_log', expect: { '': {} } });

// ---------------- 工具函数 ----------------
function notify(msg, type) {
	ui.addTimeLimitedNotification(null, E('p', msg), 5000, type || 'info');
}

function humanSize(bytes) {
	if (!bytes || bytes < 0) return '-';
	if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MiB';
	if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB';
	return bytes + ' B';
}

// ArrayBuffer -> base64。分块拼 binary 再 btoa, 避免 apply 参数过多爆栈。
function bufToBase64(buf) {
	const bytes = new Uint8Array(buf);
	const STEP = 0x8000;
	let binary = '';
	for (let i = 0; i < bytes.length; i += STEP)
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
	return btoa(binary);
}

// 用 FileReader 读取指定切片为 ArrayBuffer(兼容老浏览器)
function readSlice(file, start, end) {
	return new Promise((resolve, reject) => {
		const fr = new FileReader();
		fr.onload = () => resolve(fr.result);
		fr.onerror = () => reject(new Error('读取文件失败'));
		fr.readAsArrayBuffer(file.slice(start, end));
	});
}

// 统一的错误结果判定: 后端返回 { success:false, error } 或 { error }
function checkResult(res) {
	if (!res || res.error) throw new Error((res && res.error) || '后端无响应');
	if (res.success === false) throw new Error(res.error || '操作失败');
	return res;
}

// ---------------- 日志轮询 ----------------
// 操作开始后启动轮询, 直至后端 CORE_LOCK 消失; 结束后刷新状态表格。
let logTimer = null;
function startLogPolling(logEl, onDone) {
	if (logTimer) window.clearInterval(logTimer);
	const tick = () => {
		L.resolveDefault(callCoreLog(), {}).then(res => {
			if (logEl) {
				logEl.textContent = (res && res.log) || '';
				logEl.scrollTop = logEl.scrollHeight;
			}
			if (res && res.running === false) {
				if (logTimer) { window.clearInterval(logTimer); logTimer = null; }
				if (onDone) onDone();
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
	load() {
		return Promise.all([L.resolveDefault(callCoreInfo(), null)]);
	},

	render(data) {
		const info = (data[0] && data[0].core) || {};
		const chunkMax = (data[0] && data[0].chunk_max) || 49152;

		// ===== 状态区: 手写 DOM 表格 =====
		// 不能用 form.TableSection: 它按 UCI section 类型取行(cfgsections()),
		// 本页没有 corestatus 类型的 UCI 段, 于是 tbody 只会渲染一个几乎不可见的
		// 占位行, 页面表现为「只有标题、没有任何数据」。这里直接建表, 不依赖 UCI。
		const cellEls = {};
		const cellInput = (key, value) => {
			const el = E('input', {
				'type': 'text',
				'readonly': '',
				'style': 'width:100%;padding:0;border:unset;background:transparent;text-align:center;font-weight:bold;font-size:inherit'
			});
			el.value = value;
			cellEls[key] = el;
			return el;
		};

		const defs = [
			['_version', _('内核版本'), info.version || '-'],
			['_arch', _('系统架构'), (info.arch || '-') + (info.machine ? ' / ' + info.machine : '')],
			['_size', _('文件大小'), humanSize(info.size)],
			['_installed', _('安装状态'), info.installed ? _('已安装') : _('未安装')],
			['_running', _('运行状态'), info.running ? _('运行中') : _('未运行')],
			['_backup', _('备份状态'), info.backup ? _('有备份') : _('无备份')],
			['_space', _('临时空间'), info.tmp_free_kb ? humanSize(info.tmp_free_kb * 1024) : '-']
		];

		const statusSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('内核状态')),
			E('div', { 'style': 'overflow-x:auto' },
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
								'style': 'text-align:center;white-space:nowrap;min-width:90px'
							}, cellInput(d[0], d[2])))))
				]))
		]);

		// 刷新状态区: 重新拉 core_info, 原地改写只读 input 的值
		const refreshStatus = () => L.resolveDefault(callCoreInfo(), null).then(res => {
			const c = (res && res.core) || {};
			const vals = {
				'_version': c.version || '-',
				'_arch': (c.arch || '-') + (c.machine ? ' / ' + c.machine : ''),
				'_size': humanSize(c.size),
				'_installed': c.installed ? _('已安装') : _('未安装'),
				'_running': c.running ? _('运行中') : _('未运行'),
				'_backup': c.backup ? _('有备份') : _('无备份'),
				'_space': c.tmp_free_kb ? humanSize(c.tmp_free_kb * 1024) : '-'
			};
			Object.keys(vals).forEach(k => {
				if (cellEls[k]) cellEls[k].value = vals[k];
			});
		});

		// ---------- 操作区: 单一卡片 ----------
		// 升级 / 上传 / 删除整合到一个模块, 按钮排成一行; URL 与文件选择放在
		// 模态弹窗里, 保持页面紧凑(参考 Oxidns 的操作区布局)。
		const wrap = E('div', { 'class': 'cbi-section', 'style': 'margin-top:16px' });

		// 日志元素提前声明: 各操作启动轮询时共用同一个 <pre>
		const logEl = E('pre', {
			'id': 'mosdns_core_log',
			'style': 'background:#1e1e28;color:#ccc;padding:10px;border-radius:6px;max-height:260px;overflow:auto;white-space:pre-wrap;min-height:60px'
		}, _('暂无操作日志'));

		// 模态弹窗通用页脚: 取消 + 主操作按钮
		const modalFooter = (okLabel, okClass, okFn) => [
			E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, _('取消')),
			E('button', { 'class': 'cbi-button ' + (okClass || 'cbi-button-positive'), 'click': okFn }, okLabel)
		];

		// --- 在线升级: 弹窗内输入下载地址 ---
		const upgIn = E('input', {
			'type': 'text',
			'class': 'cbi-input-text',
			'style': 'width:100%',
			'placeholder': 'https://.../mosdns-mipsel_24kc 或 .apk / .tar.gz'
		});
		const doUpgrade = () => {
			const url = (upgIn.value || '').trim();
			if (!/^https?:\/\//.test(url)) {
				notify(_('请填写有效的 http(s) 下载地址'), 'error');
				return;
			}
			ui.hideModal();
			L.resolveDefault(callCoreUpgrade(url, true), {})
				.then(checkResult)
				.then(() => {
					notify(_('下载完成, 开始安装内核'), 'info');
					startLogPolling(logEl, refreshStatus);
				})
				.catch(e => notify(_('升级失败: %s').format(e.message), 'error'));
		};
		const upgBtn = E('button', {
			'class': 'cbi-button cbi-button-positive',
			'click': () => {
				upgIn.value = '';
				ui.showModal(_('在线升级内核'), [
					E('p', { 'class': 'cbi-modal-descr' },
						_('填写内核下载地址, 支持裸 ELF 二进制, 或包含 usr/bin/mosdns 的 apk / tar.gz 包。安装前会自动校验架构与可执行性, 失败自动回滚。')),
					E('div', { 'style': 'margin-top:8px' }, upgIn)
				], modalFooter(_('下载并安装'), 'cbi-button-positive', doUpgrade));
				upgIn.focus();
			}
		}, _('在线升级'));

		// --- 上传内核: 弹窗内选文件 + 进度条 ---
		const fileIn = E('input', { 'type': 'file', 'class': 'cbi-input-file', 'accept': '.bin,.apk,.gz,.tar.gz' });
		const keepCb = E('input', { 'type': 'checkbox', 'id': 'mosdns_core_keep_backup', 'checked': 'checked' });
		const progWrap = E('div', { 'style': 'display:none;margin-top:10px' });
		const progBar = E('div', {
			'style': 'height:8px;background:#ddd;border-radius:4px;overflow:hidden'
		}, E('div', { 'id': 'mosdns_core_prog_inner', 'style': 'height:100%;width:0%;background:#3c8dbc;transition:width .15s' }));
		const progText = E('span', { 'id': 'mosdns_core_prog_text', 'class': 'cbi-section-descr' }, '0%');
		progWrap.appendChild(E('div', {}, [progBar, progText]));

		const setProgress = pct => {
			const inner = document.getElementById('mosdns_core_prog_inner');
			const txt = document.getElementById('mosdns_core_prog_text');
			if (inner) inner.style.width = pct + '%';
			if (txt) txt.textContent = pct + '%';
		};

		const doUpload = async ev => {
			const btn = ev && ev.target ? ev.target : null;
			const file = fileIn.files && fileIn.files[0];
			if (!file) { notify(_('请先选择内核文件'), 'error'); return; }
			if (info.tmp_free_kb && file.size > info.tmp_free_kb * 1024 * 0.6) {
				notify(_('文件过大, 路由器临时空间不足'), 'error');
				return;
			}
			if (btn) btn.disabled = true;
			progWrap.style.display = '';
			try {
				const total = file.size;
				let offset = 0;
				while (offset < total) {
					const end = Math.min(offset + chunkMax, total);
					const buf = await readSlice(file, offset, end);
					const b64 = bufToBase64(buf);
					const res = await L.resolveDefault(callUploadChunk(b64, offset, end >= total, file.name), {});
					checkResult(res);
					offset = end;
					setProgress(Math.round((offset / total) * 100));
				}
				const c = await L.resolveDefault(callUploadCommit(keepCb.checked), {});
				checkResult(c);
				ui.hideModal();
				notify(_('上传完成, 开始校验安装'), 'info');
				startLogPolling(logEl, refreshStatus);
			} catch (e) {
				if (btn) btn.disabled = false;
				notify(_('上传失败: %s').format(e.message), 'error');
			}
		};
		const uplBtn = E('button', {
			'class': 'cbi-button cbi-button-action',
			'click': () => {
				fileIn.value = '';
				setProgress(0);
				progWrap.style.display = 'none';
				ui.showModal(_('上传内核'), [
					E('p', { 'class': 'cbi-modal-descr' },
						_('从本机选择内核文件, 将分块上传至路由器临时目录, 校验通过后替换现有内核。')),
					E('div', { 'style': 'margin-top:8px' }, fileIn),
					E('label', { 'style': 'display:inline-flex;gap:6px;align-items:center;margin-top:10px' }, [keepCb, _('替换前备份现有内核')]),
					progWrap
				], modalFooter(_('上传并安装'), 'cbi-button-action', doUpload));
			}
		}, _('上传内核'));

		// --- 删除 / 恢复: 危险操作, 行内二次确认 ---
		const delBtn = E('button', { 'class': 'cbi-button cbi-button-negative' }, _('删除内核'));
		const rstBtn = E('button', { 'class': 'cbi-button' }, _('恢复备份'));
		let confirmTimer = null;
		const resetDel = () => { delBtn.textContent = _('删除内核'); delBtn.dataset.confirm = ''; };
		delBtn.onclick = () => {
			if (delBtn.dataset.confirm !== '1') {
				delBtn.dataset.confirm = '1';
				delBtn.textContent = _('再次点击确认删除');
				if (confirmTimer) window.clearTimeout(confirmTimer);
				confirmTimer = window.setTimeout(resetDel, 5000);
				return;
			}
			if (confirmTimer) { window.clearTimeout(confirmTimer); confirmTimer = null; }
			resetDel();
			delBtn.disabled = true;
			L.resolveDefault(callCoreDelete(true), {})
				.then(checkResult)
				.then(() => { notify(_('内核已删除'), 'info'); delBtn.disabled = false; refreshStatus(); })
				.catch(e => { delBtn.disabled = false; notify(_('删除失败: %s').format(e.message), 'error'); });
		};
		rstBtn.onclick = () => {
			rstBtn.disabled = true;
			L.resolveDefault(callCoreRestore(), {})
				.then(checkResult)
				.then(() => {
					notify(_('开始从备份恢复内核'), 'info');
					startLogPolling(logEl, refreshStatus);
				})
				.catch(e => { rstBtn.disabled = false; notify(_('恢复失败: %s').format(e.message), 'error'); });
		};

		// 操作卡片: 描述 + 一行按钮(升级 / 上传 / 恢复 / 删除)
		wrap.appendChild(E('div', { 'class': 'cbi-section-node' }, [
			E('h3', {}, _('操作')),
			E('p', { 'class': 'cbi-section-descr' },
				_('LuCI 可在线下载官方内核包(裸 ELF / apk / tar.gz), 也可以安装从本机上传的单个 mosdns 二进制。安装前会自动备份现有内核, 失败自动回滚。')),
			E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;margin-top:6px' }, [upgBtn, uplBtn, rstBtn, delBtn])
		]));

		// ---------- 操作日志 ----------
		const logBtn = E('button', { 'class': 'cbi-button' }, _('刷新日志'));
		logBtn.onclick = () => L.resolveDefault(callCoreLog(), {}).then(res => {
			logEl.textContent = (res && res.log) || _('暂无操作日志');
			logEl.scrollTop = logEl.scrollHeight;
		});
		wrap.appendChild(E('div', { 'class': 'cbi-section-node', 'style': 'margin-top:18px' }, [
			E('h3', {}, _('操作日志')), logEl,
			E('div', { 'style': 'margin-top:8px' }, [logBtn])
		]));

		// 进页面先拉一次日志(可能有上次安装残留)
		L.resolveDefault(callCoreLog(), {}).then(res => {
			if (res && res.log) logEl.textContent = res.log;
		});

		// 页面根节点: 标题 + 描述 + 状态表 + 功能卡片
		// 返回 Promise 与 basic.js 的 m.render() 保持一致, 兼容 LuCI 的调用方式
		return Promise.resolve(E('div', { 'class': 'cbi-map' }, [
			E('h2', { 'name': 'content' }, _('MosDNS 内核')),
			E('div', { 'class': 'cbi-map-descr' },
				_('在此管理 mosdns 内核二进制: 在线升级、本地上传或删除。所有文件操作均由后端完成, 前端仅负责交互。')),
			statusSection,
			wrap
		]));
	}
});
