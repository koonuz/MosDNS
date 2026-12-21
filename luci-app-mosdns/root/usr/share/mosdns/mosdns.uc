#!/usr/bin/env ucode

'use strict';

// 历史 action (interface_dns / get_adlist / update / update_adlist) 已废弃：
// DNS 行为全部来自 /etc/mosdns/config_custom.yaml，规则订阅由 rpcd 的
// rule_update 处理。保留空壳仅为兼容旧调用，不再读取 UCI 的 adblock/ad_source。
let action = ARGV[0];
exit(0);
