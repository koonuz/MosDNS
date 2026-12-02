// ============================================================================
// MosDNS LuCI 视图脚本 —— 对应一级菜单「内核」(Core)
// 目的: 前后端分离。LuCI 前端只负责展示状态、选文件、分块上传与进度,
//       内核的下载/校验/备份/替换/删除/回滚全部由后端 rpcd 方法完成。
// 文件结构:
//   ① require 依赖   ② 后端 RPC 声明   ③ 工具函数(通知/格式化/base64/日志)
//   ④ 状态表格渲染   ⑤ 三个功能卡片(升级 / 上传 / 删除)   ⑥ view.extend
// 后端方法见 /usr/share/rpcd/ucode/luci.mosdns 的 core_* 段。
// ============================================================================
'use strict';
'require form';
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
		const m = new form.Map(
			'mosdns',
			_('MosDNS 内核'),
			_('在此管理 mosdns 内核二进制: 在线升级、本地上传或删除。所有文件操作均由后端完成, 前端仅负责交互。')
		);

		// ===== 状态区: 与 basic.js 一致的 TableSection, 标题与内容居中 =====
		if (!document.getElementById('mosdns_core_center')) {
			document.head.appendChild(E('style', { id: 'mosdns_core_center' },
				'#cbi-mosdns-corestatus .cbi-section-table th, #cbi-mosdns-corestatus .cbi-section-table td, #cbi-mosdns-corestatus .cbi-section-table input { text-align: center; }'));
		}
		let s = m.section(form.TableSection, 'corestatus', _('内核状态'));
		s.anonymous = true;

		// 状态值用 DummyValue 返回带固定 id 的只读 input(与 basic.js 的 renderStatus 一致),
		// 后续操作完成后可直接按 id 原地改写, 不必重建表格或刷新整页。
		const addCell = (key, label, value) => {
			let o = s.option(form.DummyValue, key, label);
			o.cfgvalue = () => {
				const el = E('input', {
					id: 'mosdns_core_' + key,
					style: 'border:unset;font-weight:bold',
					readonly: ''
				});
				el.value = value;
				return el;
			};
			return o;
		};
		addCell('_version', _('内核版本'), info.version || '-');
		addCell('_arch', _('系统架构'), (info.arch || '-') + (info.machine ? ' / ' + info.machine : ''));
		addCell('_size', _('文件大小'), humanSize(info.size));
		addCell('_installed', _('安装状态'), info.installed ? _('已安装') : _('未安装'));
		addCell('_running', _('运行状态'), info.running ? _('运行中') : _('未运行'));
		addCell('_backup', _('备份状态'), info.backup ? _('有备份') : _('无备份'));
		addCell('_space', _('临时空间'), info.tmp_free_kb ? humanSize(info.tmp_free_kb * 1024) : '-');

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
				const el = document.getElementById('mosdns_core_' + k);
				if (el) el.value = vals[k];
			});
		});

		// 复用 basic.js 的 Map.render 结果, 在其后追加自定义功能卡片
		return m.render().then(node => {
			const wrap = E('div', { 'class': 'cbi-section', 'style': 'margin-top:16px' });

			// 日志元素提前声明: 各功能区启动轮询时共用同一个 <pre>
			const logEl = E('pre', {
				'id': 'mosdns_core_log',
				'style': 'background:#1e1e28;color:#ccc;padding:10px;border-radius:6px;max-height:260px;overflow:auto;white-space:pre-wrap;min-height:60px'
			}, _('暂无操作日志'));

			// ---------- 卡片一: 在线升级 ----------
			const urlIn = E('input', {
				'type': 'text',
				'class': 'cbi-input-text',
				'style': 'width:100%;max-width:520px',
				'placeholder': 'https://.../mosdns-mipsel_24kc 或 .apk / .tar.gz'
			});
			const upgBtn = E('button', { 'class': 'cbi-button cbi-button-positive' }, _('在线升级'));
			const upgDesc = E('p', { 'class': 'cbi-section-descr' },
				_('填写内核下载地址。支持裸 ELF 二进制, 或包含 usr/bin/mosdns 的 apk / tar.gz 包。升级前会自动校验架构与可执行性, 失败自动回滚。'));
			upgBtn.onclick = () => {
				const url = (urlIn.value || '').trim();
				if (!/^https?:\/\//.test(url)) {
					notify(_('请填写有效的 http(s) 下载地址'), 'error');
					return;
				}
				upgBtn.disabled = true;
				L.resolveDefault(callCoreUpgrade(url, true), {})
					.then(checkResult)
					.then(() => {
						notify(_('下载完成, 开始安装内核'), 'info');
						startLogPolling(logEl, () => { upgBtn.disabled = false; refreshStatus(); });
					})
					.catch(e => { upgBtn.disabled = false; notify(_('升级失败: %s').format(e.message), 'error'); });
			};
			wrap.appendChild(E('div', { 'class': 'cbi-section-node' }, [
				E('h3', {}, _('在线升级')), upgDesc,
				E('div', { 'style': 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, [urlIn, upgBtn])
			]));

			// ---------- 卡片二: 上传内核 ----------
			const fileIn = E('input', { 'type': 'file', 'class': 'cbi-input-file', 'accept': '.bin,.apk,.gz,.tar.gz' });
			const keepCb = E('input', { 'type': 'checkbox', 'id': 'mosdns_core_keep_backup', 'checked': 'checked' });
			const uplBtn = E('button', { 'class': 'cbi-button cbi-button-action' }, _('上传并安装'));
			const progWrap = E('div', { 'style': 'display:none;margin-top:10px' });
			const progBar = E('div', {
				'style': 'height:8px;background:#ddd;border-radius:4px;overflow:hidden'
			}, E('div', { 'id': 'mosdns_core_prog_inner', 'style': 'height:100%;width:0%;background:#3c8dbc;transition:width .15s' }));
			const progText = E('span', { 'id': 'mosdns_core_prog_text', 'class': 'cbi-section-descr' }, '0%');
			progWrap.appendChild(E('div', {}, [progBar, progText]));
			const uplDesc = E('p', { 'class': 'cbi-section-descr' },
				_('从本机选择内核文件上传。文件将分块上传至路由器临时目录, 校验通过后替换现有内核; 建议保留备份以便回滚。'));

			const setProgress = pct => {
				const inner = document.getElementById('mosdns_core_prog_inner');
				const txt = document.getElementById('mosdns_core_prog_text');
				if (inner) inner.style.width = pct + '%';
				if (txt) txt.textContent = pct + '%';
			};

			uplBtn.onclick = async () => {
				const file = fileIn.files && fileIn.files[0];
				if (!file) { notify(_('请先选择内核文件'), 'error'); return; }
				if (info.tmp_free_kb && file.size > info.tmp_free_kb * 1024 * 0.6) {
					notify(_('文件过大, 路由器临时空间不足'), 'error');
					return;
				}
				uplBtn.disabled = true;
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
					notify(_('上传完成, 开始校验安装'), 'info');
					startLogPolling(logEl, () => { uplBtn.disabled = false; refreshStatus(); });
				} catch (e) {
					uplBtn.disabled = false;
					notify(_('上传失败: %s').format(e.message), 'error');
				}
			};
			wrap.appendChild(E('div', { 'class': 'cbi-section-node', 'style': 'margin-top:18px' }, [
				E('h3', {}, _('上传内核')), uplDesc,
				E('div', { 'style': 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, [fileIn, uplBtn]),
				E('label', { 'style': 'display:inline-flex;gap:6px;align-items:center;margin-top:10px' }, [keepCb, _('替换前备份现有内核')]),
				progWrap
			]));

			// ---------- 卡片三: 删除 / 恢复 (危险操作, 二次确认) ----------
			const delBtn = E('button', { 'class': 'cbi-button cbi-button-negative' }, _('删除内核'));
			const rstBtn = E('button', { 'class': 'cbi-button' }, _('恢复备份'));
			const delDesc = E('p', { 'class': 'cbi-section-descr' },
				_('删除会停止 mosdns 服务并移除内核二进制, 但保留本界面与后端脚本, 之后可重新上传或升级。删除前默认自动备份到路由器临时目录。'));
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
						startLogPolling(logEl, () => { rstBtn.disabled = false; refreshStatus(); });
					})
					.catch(e => { rstBtn.disabled = false; notify(_('恢复失败: %s').format(e.message), 'error'); });
			};
			wrap.appendChild(E('div', { 'class': 'cbi-section-node', 'style': 'margin-top:18px' }, [
				E('h3', {}, _('删除与恢复')), delDesc,
				E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap' }, [delBtn, rstBtn])
			]));

			// ---------- 卡片四: 操作日志 ----------
			const logBtn = E('button', { 'class': 'cbi-button' }, _('刷新日志'));
			logBtn.onclick = () => L.resolveDefault(callCoreLog(), {}).then(res => {
				logEl.textContent = (res && res.log) || _('暂无操作日志');
				logEl.scrollTop = logEl.scrollHeight;
			});
			wrap.appendChild(E('div', { 'class': 'cbi-section-node', 'style': 'margin-top:18px' }, [
				E('h3', {}, _('操作日志')), logEl,
				E('div', { 'style': 'margin-top:8px' }, [logBtn])
			]));

			node.appendChild(wrap);
			// 进页面先拉一次日志(可能有上次安装残留)
			L.resolveDefault(callCoreLog(), {}).then(res => {
				if (res && res.log) logEl.textContent = res.log;
			});
			return node;
		});
	}
});
