include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-mosdns
PKG_VERSION:=1.7.15
PKG_RELEASE:=1

# luci.mk 给 i18n 子包用的是 PKG_PO_VERSION（见 luci.mk:336 VERSION:=$(PKG_PO_VERSION)），
# 默认由 findrev 取 po 目录的 git 修订；SDK 编译时包目录不带 .git、且 findrev 在
# SDK 根目录找不到 ./po/*，会回退成 "0"，导致语言包名为 ...-0.apk，且与旧包同版本
# 无法覆盖升级。这里显式设成与主包一致，便于 apk 正常识别升级。
PKG_PO_VERSION:=$(PKG_VERSION)-r$(PKG_RELEASE)

LUCI_TITLE:=LuCI Support for mosdns
LUCI_PKGARCH:=all
LUCI_DEPENDS:=+mosdns +uclient-fetch +ucode

PKG_MAINTAINER:=sbwml <admin@cooluc.com>

define Package/$(PKG_NAME)/conffiles
/etc/config/mosdns
/etc/mosdns/cache.dump
/etc/mosdns/config_custom.yaml
/etc/mosdns/rule
/etc/mosdns/stats.dump
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
