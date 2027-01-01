# MosDNS

✨ 基于 [`sbwml/luci-app-mosdns`](https://github.com/sbwml/luci-app-mosdns) `v5` 的个性化版本。

### 🖇️ 自定义修改

1. 同步上游代码后应用 MosDNS 自定义内容（`luci-app-mosdns` 整包接管，不再用补丁）
   > **Customized paths**: `maint/manifests/restore-paths.txt`  
   > **Maintenance scripts**: `maint/scripts/`（原 `maint/patches/` 已停用，见该目录 README）
2. 去掉 `v2ray-geoip` / `v2ray-geosite` / `v2dat` / `geo2txt` 依赖与打包
3. 启动时不再执行 `v2dat_dump`
4. 修复 ImageBuilder 安装阶段 init 顶层调用 `uci` 的问题
5. 所有自维护内核补丁统一以 `mosdns/patches/*-custom-*.patch` 命名（当前为 `601`、`900–904`、`9101–9106`），与上游 `1xx`/`2xx` 补丁明确隔离
6. 为 mosdns 内核增加 `query_set` 插件：一个由查询自动生长、并自动持久化的域名集合（5 分钟批量刷盘，重建落盘前 `fsync` 保证断电安全）
   > **Kernel patch**: `mosdns/patches/900-custom-add-query_set-domain-set-plugin.patch`
   > **用法**: `- exec: $tag` 记录当前请求域名，`- matches: qname $tag` 直接当域名集合用（精确匹配，不含子域）
7. 修复空响应 SOA owner，并按 RFC 2308 为 `reject 0` / `reject 3` 添加 300 秒负缓存 SOA；错误类返回码保持原行为
   > **Patch**: `mosdns/patches/901-custom-fix-negative-response-soa.patch`
8. 修复上游极快回包（如本机 mihomo）被丢弃导致的 1 秒解析卡顿
   > **Patch**: `mosdns/patches/902-custom-fix-transport-keep-early-reply.patch`
9. 修复缓存 dump 未保存写入时间，重启后恢复条目 TTL 恒为 1 的问题
   > **Patch**: `mosdns/patches/903-custom-fix-cache-dump-stored-time.patch`
10. 修复 DoT/TCP 管道半开死连接超时长于查询超时及并发读超时覆盖竞态导致的 5 秒报错与 10-60 秒卡顿，实现 2.5 秒内自动断链重拨自愈
   > **Patch**: `mosdns/patches/904-custom-fix-transport-pipeline-dead-conn.patch`
11. 修复统计页漏读 `/tmp/hosts/odhcpd`、`/tmp/hosts/dhcp.<cfgid>` 及 UCI 静态主机导致设备名称缺失的问题
   > **Location**: `luci-app-mosdns/root/usr/share/rpcd/ucode/luci.mosdns` 的 `get_client_leases()`（由 restore 清单铺设，非补丁）
12. stats_api 的 top_domains 增加 `last_date`（每个域名最后查询的 Unix 秒），随 stats dump 的 `last_seen` 字段持久化；供缓存预热筛选「最近活跃的域名」
   > **Patch**: `mosdns/patches/9105-custom-stats-api-last-date.patch`
   > **LuCI**: `luci-app-mosdns/htdocs/luci-static/resources/view/mosdns/warmup.js`（缓存预热页，参照 atomdns 的「首次时间 + 间隔分钟」调度 + 立即预热/取消）
   > 未重编译内核时预热页自动降级：从 `/api/v1/logs` 推断域名最后查询时间（受 2000 条环形缓冲限制）
13. stats_api 新增清空全部统计端点 `POST /api/v1/stats/clear`：清零累计计数/延迟/QPS，清空排行榜（含 last_seen）、历史趋势与查询日志，并立即重写落盘文件；供数据统计页「清空数据统计」按钮调用
   > **Patch**: `mosdns/patches/9106-custom-stats-api-clear-all.patch`
   > **LuCI**: `luci-app-mosdns/htdocs/luci-static/resources/view/mosdns/statistics.js`（标题行右侧按钮 + 二次确认弹窗）
14. forward 插件增加 `winner_total` 指标，按上游记录实际胜出次数，便于判断哪条上游真正在应答
   > **Patch**: `mosdns/patches/601-custom-add-forward-winner-total-metric.patch`
15. `query_set` 域名集合支持 TTL 过期，并按 `domain|first|last|hits` v2 格式持久化（兼容旧纯域名文件）
   > **Patch**: `mosdns/patches/9101-custom-query-set-ttl-expiry.patch`
16. `query_set` 增加 HTTP API（`status` / `show` / `flush` / `remove` / `save`），供域名学习页读写与清空
   > **Patch**: `mosdns/patches/9102-custom-query-set-http-api.patch`
17. `query_set` 在优雅退出（SIGTERM）时强制全量重写，持久化 Match 命中的 hits 计数
   > **Patch**: `mosdns/patches/9103-custom-query-set-persist-hits-on-shutdown.patch`
18. `query_set` 后台刷盘间隔改为可配置 `interval`（写在 `args` 下，单位秒，默认 300，范围 30–86400），减少路由器 flash 写入
   > **Patch**: `mosdns/patches/9104-custom-query-set-flush-interval.patch`

### 📊 功能对比

本仓库谱系：[`IrineSistiana/mosdns`](https://github.com/IrineSistiana/mosdns)（内核上游）→ [`sbwml/luci-app-mosdns`](https://github.com/sbwml/luci-app-mosdns) `v5`（OpenWrt 打包 + 1xx/2xx 补丁栈 + 原版 LuCI）→ [`vitoegg/MosDNS`](https://github.com/vitoegg/MosDNS)（query_set 等内核补丁）→ 本仓库。三个层面的差异如下。

#### 1. 内核 vs [`IrineSistiana/mosdns`](https://github.com/IrineSistiana/mosdns) v5.3.4 上游

**继承自 1xx/2xx 补丁栈**（sbwml/vitoegg 链路引入，本仓库沿用）：

| 功能 | 说明 |
|---|---|
| 规则集热重载 | `domain_set` / `ip_set` / `hosts` / `redirect` / `arbitrary` / `adblock_set` 每 3 秒轮询 `files` 的 mtime，变化后后台重建并以 `atomic.Pointer` 原子替换快照，改规则无需重启（`206`） |
| `adblock_set` 数据源 | 支持 AdGuard / Easylist / hosts 等格式作 qname 拦截匹配器（`207`/`208`/`210`） |
| `stats_api` 统计插件 | 请求量/排行榜/历史趋势/实时 QPS，支持落盘持久化（`216`–`224` 等一串修复增强） |
| 缓存主动预热 | cache 插件 prefetch：过期前主动刷新热点条目（`213`/`214`） |
| 日志轮转 | log 插件支持 `size` / `backups` 配置，修复轮转后日志空洞问题（`209`/`212`/`215`） |
| 查询日志 | 独立 query log 支持（`211`） |
| fallback / 并发修复 | 保留上游与查询上下文元数据、EDNS0 选项透传、并发竞态修复（`225`/`227`/`229`） |

**本仓库独有 `custom` 补丁**（`601` / `9xx` / `91xx`）：

| 补丁 | 功能 |
|---|---|
| `900` + `9101`–`9104` | `query_set` 插件全家桶：查询自动生长、自动持久化的域名集合，TTL 过期、hits 计数、HTTP API（`status`/`show`/`flush`/`remove`/`save`）、优雅退出全量落盘、可配置刷盘间隔 |
| `601` | forward 插件 `winner_total` 指标，按上游统计实际胜出次数 |
| `901` | 空响应 SOA owner 修复 + RFC 2308 负缓存 SOA |
| `902` | 上游极快回包不再被丢弃，消除本机代理场景 1 秒解析卡顿 |
| `903` | 缓存 dump 保存写入时间，重启恢复后 TTL 不再恒为 1 |
| `904` | DoT/TCP 管道半开死连接 2.5 秒自愈，消除 5 秒报错与 10–60 秒卡顿 |
| `9105` | stats_api top_domains 增加 `last_date`（最后查询时间），供缓存预热筛选最近活跃域名 |
| `9106` | stats_api `POST /api/v1/stats/clear` 一键清空全部统计 |

#### 2. LuCI 应用 vs [`sbwml/luci-app-mosdns`](https://github.com/sbwml/luci-app-mosdns) `v5`

sbwml 原版 5 个页面：基本设置 / 日志 / 规则 / 统计 / 内核更新。本仓库将 LuCI 整包重写（vendored 接管，不再以补丁表达），现为 8 个页面 + 共享模块：

| 页面 | sbwml 原版 | 本仓库 |
|---|---|---|
| 基本设置 `basic.js` | ✅ | ✅ 重写（精简死代码、恢复 reload 触发等） |
| 日志 `logs.js` | ✅ | ✅ 重写（搜索词 URL 编码、清空按钮、大文件走流式通道） |
| 规则列表 `rules.js` | ✅ | ✅ 重写（多标签编辑器、`cgi-upload` 大文件原子写入、显示管理、规则启用判定列） |
| 数据统计 `statistics.js` | ✅ 基础统计 | ✅ 重写（Top 客户端含设备名解析、Top 域名/上游、历史趋势、实时 QPS、一键清空） |
| **核心管理 `core.js`** | ❌ | ✅ 新增（内核版本/安装状态、下载安装/升级/备份恢复，1 秒日志跟踪） |
| **订阅管理 `subscriptions.js`** | ❌ | ✅ 新增（订阅 URL 多时刻定时自动更新、行过滤、更新锁与执行日志、规则「是否启用」判定） |
| **域名学习 `autolearn.js`** | ❌ | ✅ 新增（`query_set` 域名自动学习，TTL/命中数管理、手动增删、清空） |
| **缓存预热 `warmup.js`** | ❌ | ✅ 新增（按 QPS 限速预热、定时预热调度、按 `last_date` 筛选最近活跃域名、预热日志） |

其它整包级差异：去掉 `v2ray-geoip` / `v2ray-geosite` / `v2dat` / `geo2txt` 依赖与打包、启动不再执行 `v2dat_dump`、rpcd 后端重写为约 3000 行 ucode（33 个 ubus 方法 + 独立 ACL）、完整中文翻译、修复 ImageBuilder 安装阶段 init 顶层调用 `uci` 的问题。

#### 3. vs [`vitoegg/MosDNS`](https://github.com/vitoegg/MosDNS)（直接上游）

vitoegg 已提供：去 geo 依赖、`query_set` 基础插件（`900`）及 `901`–`904` 修复、客户端 lease 解析修复。本仓库在其基础上的增量：

- LuCI 从「补丁栈」改为整包重写（`maint/patches/000x` 已停用，见 `maint/patches/README.md`），新增核心管理 / 订阅管理 / 域名学习 / 缓存预热 4 个页面，其余 4 页全面重写；
- 内核新增 `601`（winner_total）、`9101`–`9104`（query_set TTL / HTTP API / 退出落盘 / 可配置刷盘）、`9105`（stats last_date）、`9106`（stats 清空）共 8 个补丁；
- 订阅管理（定时自动更新 + 过滤 + 执行日志）、缓存预热（QPS 限速 + 定时调度 + 活跃域名筛选）、规则启用判定等运营能力；
- 修复统计页漏读 `/tmp/hosts/odhcpd`、`/tmp/hosts/dhcp.<cfgid>` 及 UCI 静态主机导致设备名缺失的问题（`luci.mosdns` 的 `get_client_leases()`，由 restore 清单铺设）。

### 🙏 致谢

感谢 [`IrineSistiana/mosdns`](https://github.com/IrineSistiana/mosdns)、[`sbwml/luci-app-mosdns`](https://github.com/sbwml/luci-app-mosdns) 与 [`vitoegg/MosDNS`](https://github.com/vitoegg/MosDNS)。
