# luci-app-ppsk

LuCI page for **Wi-Fi PPSK** (private pre-shared keys): one SSID, several passwords, and each password puts the device into its own VLAN/network. It's under **Network → Wi-Fi PPSK**.

It doesn't need any backend: it edits OpenWrt's native `wifi-vlan` and `wifi-station` sections in `/etc/config/wireless`. hostapd's `wpa_psk_file` and `vlan_file` then do the actual work.

## What it does

- **Checks box:** lists every SSID that uses PPSK. It warns about:
  - WPA3/SAE (SAE can only match one of the passwords)
  - non-PSK encryption
  - `dynamic_vlan` being off
  - passwords that point to a VLAN that doesn't exist on their SSID
  - VLANs that point to a network that doesn't exist

  A one-click **Fix** switches the SSID to WPA2 (`psk2+ccmp`, PMF optional) and turns on dynamic VLAN.
- **Networks** (`wifi-vlan`): name, VLAN ID, target network, SSIDs. The name length is checked against `IFNAMSIZ`, because the sub-interface is `<ifname>-<name>`.
- **Add network… wizard:** in one step it creates:
  - a bridge and a static interface
  - a DHCP server (`dhcpv4=server`)
  - an isolated firewall zone (input/forward REJECT, DHCP + DNS allowed)
  - an optional WAN forwarding and an optional LAN→network forwarding
  - the `wifi-vlan` mapping

  It refuses overlapping subnets and VLAN IDs that are already used.
- **Passwords** (`wifi-station`): label, key, network, SSIDs, optional MAC restriction. A key is refused if another entry on the same SSID already uses it without a different MAC binding, or if it equals the SSID's main key.
- **Connected devices:** a live table (5 s refresh) per SSID and VLAN, with hostname/IP from DHCP and a **Kick** button (deauth plus a 10 s ban).

## Requirements

- OpenWrt with the ucode wifi scripts (23.05+ / snapshot) and full `wpad`/`hostapd`.
- The SSID must use WPA2-PSK. WPA3-SAE PPSK would need SAE password identifiers, which most clients don't support.

## Install without building

```sh
ssh root@router 'mkdir -p /www/luci-static/resources/view/ppsk'
ssh root@router 'cat > /www/luci-static/resources/view/ppsk/ppsk.js' < htdocs/luci-static/resources/view/ppsk/ppsk.js
ssh root@router 'cat > /usr/share/luci/menu.d/luci-app-ppsk.json' < root/usr/share/luci/menu.d/luci-app-ppsk.json
ssh root@router 'cat > /usr/share/rpcd/acl.d/luci-app-ppsk.json' < root/usr/share/rpcd/acl.d/luci-app-ppsk.json
ssh root@router 'rm -rf /tmp/luci-*; service rpcd reload'
```

A manual install doesn't survive a sysupgrade. Either add the three paths to `/etc/sysupgrade.conf` or build the package: drop this folder into `feeds/luci/applications/` and run `make package/luci-app-ppsk/compile`.

## Ideas / roadmap

1. **Share a password as a QR code.** Add a `WIFI:T:WPA;S:<ssid>;P:<key>;;` QR code and a "reveal" toggle per password, so guests just scan it.
2. **Password generator.** Add a "Generate" button in the key field (8–12 chars, no ambiguous characters).
3. **Expiring guest passwords.** Store an `expires` option and have a cron/ucode job delete the station and kick its clients.
4. **Per-network bandwidth limits.** Turn the hand-written `nftables.d` rate limit (used here for IoT) into a field in the wizard and network grid.
5. **Client isolation per network.** Block client↔client traffic inside a VLAN. This needs `kmod-nft-bridge` and a bridge-family rule, because netifd ignores `isolate` on wifi-vlan ports.
6. **Delete network fully.** Removing a network in the grid currently leaves its bridge, interface, DHCP and zone behind. Offer to remove the whole set created by the wizard.
7. **Access matrix editor.** A grid of zones × zones (plus "router" and "internet") that writes forwardings and rules, e.g. "home may reach RPi + printer".
8. **Multi-AP sync.** Push the same `wifi-vlan`/`wifi-station` config to dumb APs (such as the RE200) over ubus/ssh, and show their clients in the table too.
9. **Move a device.** On a connected client: "always put this MAC in network X", which creates a MAC-bound station with the same key, then kicks the client.
10. **Per-password stats.** Show the connected count and traffic per password/VLAN, with a last-seen time per device.
11. **Translations and packaging.** Add `po/` templates and a proper `PKG_VERSION`, and submit upstream to openwrt/luci.
