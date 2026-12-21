# maint/patches —— 已停用（保留目录占位）

这个目录曾经放着三个针对上游 `luci-app-mosdns` 的补丁：

| 原补丁 | 原内容 | 现在在哪 |
|---|---|---|
| `0001-disable-geodata-and-v2dat.patch` | 去掉 `mosdns.uc` 里的 `update_geodat()` / `v2dat_dump()` 调用 | 已包含在 `root/usr/share/mosdns/mosdns.uc`，由 restore 清单整文件铺设 |
| `0002-fix-init-startup.patch` | 修 `init.d` 顶层 `uci` 调用、把 `CONF` 默认值换成自己的配置 | 已包含在 `root/etc/init.d/mosdns`，同上 |
| `0003-fix-client-lease-resolution.patch` | 租约解析改为覆盖 `/tmp/hosts/*` 与 UCI 静态主机 | 已包含在 `root/usr/share/rpcd/ucode/luci.mosdns`，同上 |

## 为什么不用补丁了

这三个补丁本身**对上游 v5.3.4-r15 仍然能干净应用**（`patch --dry-run` 通过），它们失效的原因是
这个 fork 已经把 `luci-app-mosdns` 整体重写了：

| 文件 | 上游 + 原补丁 | 本仓库 |
|---|---|---|
| `root/etc/init.d/mosdns` | 891 行 | 133 行 |
| `root/usr/share/mosdns/mosdns.uc` | 349 行 | 9 行（空壳） |
| `root/usr/share/rpcd/ucode/luci.mosdns` | 359 行 | 2906 行 |

用补丁表达 2000+ 行的差异既不可维护，也会在上游每次改动时全部冲突。所以改成
**整包接管**：`maint/manifests/restore-paths.txt` 里的 `luci-app-mosdns` 会把仓库版本
原样铺到目标树，补丁层因此没有存在意义，已删除。

## 上游刷新时怎么做

1. 下载新上游源码到临时目录；
2. `sh maint/scripts/apply-customizations.sh <临时目录>` —— 会移除上游独有目录与
   geodata 打包、铺回本 fork 的 `luci-app-mosdns` 和全部自定义内核补丁，并跑一遍断言；
3. `diff -r <临时目录>/luci-app-mosdns luci-app-mosdns` 应为空；不为空说明仓库里有
   上游新特性需要手工合并；
4. 内核侧始终用 `sh maint/scripts/check-mosdns-patches.sh` 验证 `mosdns/patches/` 能否
   在真实源码上应用并通过 Go 测试。

`maint/scripts/` 里的断言会拦住最容易静默回退的几项：geodata 依赖复活、`v2dat` 启动调用
复活、`CONF` 又读回上游默认值、租约解析退回单文件。
