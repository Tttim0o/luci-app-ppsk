# SPDX-License-Identifier: Apache-2.0

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-ppsk
PKG_VERSION:=1.0.1
PKG_RELEASE:=1
PKG_LICENSE:=Apache-2.0
PKG_MAINTAINER:=Tttim0o

LUCI_TITLE:=LuCI support for Wi-Fi PPSK (per-password VLANs)
LUCI_DEPENDS:=+luci-base
LUCI_PKGARCH:=all
LUCI_URL:=https://github.com/Tttim0o/luci-app-ppsk

# Works both inside the LuCI tree (applications/luci-app-ppsk) and as a separate feed.
LUCI_MK:=$(firstword $(wildcard ../../luci.mk) $(TOPDIR)/feeds/luci/luci.mk)
include $(LUCI_MK)

# call BuildPackage - OpenWrt buildroot signature
