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

### 🙏 致谢

感谢 [`sbwml/luci-app-mosdns`](https://github.com/sbwml/luci-app-mosdns) 与 [`IrineSistiana/mosdns`](https://github.com/IrineSistiana/mosdns)。
