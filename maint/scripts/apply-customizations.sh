#!/bin/sh

# Lay this fork's customizations onto a freshly downloaded upstream
# sbwml/luci-app-mosdns tree.
#
# Model:
#   upstream tree ──┬─ remove upstream-only dirs (manifest)
#                   └─ restore fork-owned paths (manifest, verbatim)
#
# The LuCI app is vendored wholesale instead of patched: the fork rewrote it
# (extra views, ~2.5k-line rpcd backend, trimmed init script), so a patch stack
# against upstream would be unmaintainable. maint/patches/ is therefore empty;
# see maint/patches/README.md.
#
# After restoring, the result is validated so a silent upstream rename (e.g.
# geodata dependencies coming back, or the v2dat dump call reappearing) fails
# loudly instead of shipping a half-customized tree.
#
# Usage: sh maint/scripts/apply-customizations.sh <target-dir>

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
REMOVE_MANIFEST="$REPO_ROOT/maint/manifests/remove-paths.txt"
RESTORE_MANIFEST="$REPO_ROOT/maint/manifests/restore-paths.txt"
RESTORE_SKIP_PATHS="${RESTORE_SKIP_PATHS:-}"

# Single source of truth for the LUCI_DEPENDS contract: geodata deps are
# stripped from the fork's Makefile, the rest must be present. mosdns is
# intentionally not a hard dependency so installing this LuCI app does not
# pull in the official feed's mosdns binary.
# v2dat and geo2txt are both listed: upstream swapped the unpacker to geo2txt,
# keeping the old name covers a revert without another edit here.
GEODATA_DEPS='+v2ray-geoip +v2ray-geosite +v2dat +geo2txt'
REQUIRED_DEPS='+uclient-fetch'
GEODATA_PKG_DIRS='v2dat geo2txt'

usage() {
	echo "Usage: sh maint/scripts/apply-customizations.sh <target-dir>" >&2
	exit 1
}

require_file() {
	[ -f "$1" ] || {
		echo "Missing file: $1" >&2
		exit 1
	}
}

validate_restore_paths() {
	while IFS= read -r path || [ -n "$path" ]; do
		case "$path" in
			''|\#*)
				continue
				;;
		esac

		[ -e "$REPO_ROOT/$path" ] || {
			echo "Missing restore path in repo: $path" >&2
			exit 1
		}
	done < "$RESTORE_MANIFEST"
}

remove_upstream_paths() {
	[ -f "$REMOVE_MANIFEST" ] || {
		echo "Missing remove manifest: $REMOVE_MANIFEST" >&2
		exit 1
	}

	while IFS= read -r path || [ -n "$path" ]; do
		case "$path" in
			''|\#*)
				continue
				;;
		esac
		rm -rf "$TARGET_DIR/$path"
	done < "$REMOVE_MANIFEST"
}

restore_custom_paths() {
	while IFS= read -r path || [ -n "$path" ]; do
		case "$path" in
			''|\#*)
				continue
				;;
		esac

		if restore_path_is_skipped "$path"; then
			printf '[apply] restore skipped %s\n' "$path"
			continue
		fi

		rm -rf "$TARGET_DIR/$path"
		tar -C "$REPO_ROOT" -cf - "$path" | tar -C "$TARGET_DIR" -xf -
	done < "$RESTORE_MANIFEST"
}

restore_path_is_skipped() {
	path_to_check="$1"
	for skipped_path in $RESTORE_SKIP_PATHS; do
		[ "$path_to_check" = "$skipped_path" ] && return 0
	done
	return 1
}

require_single_occurrence() {
	file="$1"
	pattern="$2"
	label="$3"
	count=$(grep -F -c "$pattern" "$file" || true)
	[ "$count" = 1 ] || {
		echo "Invalid $label occurrence count: $count" >&2
		exit 1
	}
}

require_absent() {
	file="$1"
	pattern="$2"
	label="$3"
	if grep -Fq "$pattern" "$file"; then
		echo "Unexpected $label present in $file" >&2
		exit 1
	fi
}

validate_luci_depends() {
	makefile="$1"

	depends_count=$(grep -E -c '^LUCI_DEPENDS:=' "$makefile" || true)
	[ "$depends_count" = 1 ] || {
		echo "Invalid LUCI_DEPENDS line count: $depends_count" >&2
		exit 1
	}

	depends_line=$(grep -E '^LUCI_DEPENDS:=' "$makefile")
	# Pad with spaces so every dep is delimited on both sides, making the
	# case patterns below match whole tokens only (+v2dat vs +v2dat-ng).
	depends_value=" ${depends_line#LUCI_DEPENDS:=} "

	for dep in $REQUIRED_DEPS; do
		case "$depends_value" in
			*" $dep "*) ;;
			*)
				echo "Missing required dependency $dep in: $depends_line" >&2
				exit 1
				;;
		esac
	done

	for dep in $GEODATA_DEPS; do
		case "$depends_value" in
			*" $dep "*)
				echo "Unexpected dependency $dep in: $depends_line" >&2
				exit 1
				;;
		esac
	done
}

validate_mosdns_customizations() {
	makefile="$TARGET_DIR/luci-app-mosdns/Makefile"
	init_file="$TARGET_DIR/luci-app-mosdns/root/etc/init.d/mosdns"
	uc_file="$TARGET_DIR/luci-app-mosdns/root/usr/share/mosdns/mosdns.uc"
	rpcd_file="$TARGET_DIR/luci-app-mosdns/root/usr/share/rpcd/ucode/luci.mosdns"
	config_file="$TARGET_DIR/luci-app-mosdns/root/etc/config/mosdns"
	basic_file="$TARGET_DIR/luci-app-mosdns/htdocs/luci-static/resources/view/mosdns/basic.js"

	for required in "$makefile" "$init_file" "$uc_file" "$rpcd_file" "$config_file" "$basic_file"; do
		[ -f "$required" ] || {
			echo "Missing target file: $required" >&2
			exit 1
		}
	done

	validate_luci_depends "$makefile"
	# Catches a geodata dep creeping back in with a variant name (e.g. -lite),
	# which validate_luci_depends alone would let through.
	for dep in $GEODATA_DEPS; do
		require_absent "$makefile" "${dep#+}" "${dep#+} dependency"
	done

	# Init script: no top-level uci call (ImageBuilder installs run it without a
	# uci context) and no geodata dump on startup; runtime config path comes from
	# the YAML file, not from upstream's JSON mode default.
	require_absent "$init_file" 'CONF=$(uci -q get mosdns.config.configfile)' "top-level CONF uci call"
	require_absent "$init_file" 'v2dat_dump' "v2dat_dump startup call"
	require_single_occurrence "$init_file" 'config_get CONF $1 configfile "/etc/mosdns/config_custom.yaml"' "runtime CONF config_get"

	# geodata handling is stripped from mosdns.uc entirely; the helpers may stay
	# defined but must never be called.
	require_absent "$uc_file" 'update_geodat();' "update_geodat call"
	require_absent "$uc_file" 'v2dat_dump();' "v2dat_dump call"

	# Client lease resolution must cover odhcpd and dnsmasq host files, and the
	# static host lookup must not fall back to upstream's single hardcoded path.
	require_single_occurrence "$rpcd_file" "parse_hosts_file('/tmp/hosts/odhcpd');" "odhcpd host file lookup"
	require_single_occurrence "$rpcd_file" "parse_hosts_file('/tmp/hosts/dhcp');" "dnsmasq host file lookup"

	# The anonymous 'config status' section is the row source for basic.js's
	# form.TableSection('status'). It looks like dead config to a static grep
	# (bound by section type name, not by a string), but removing it makes the
	# whole status table render as an empty placeholder.
	require_single_occurrence "$basic_file" "form.TableSection, 'status'" "status TableSection binding"
	require_single_occurrence "$config_file" 'config status' "anonymous status section in default config"

	for pkg_dir in $GEODATA_PKG_DIRS; do
		[ ! -e "$TARGET_DIR/$pkg_dir" ] || {
			echo "Unexpected path present: $pkg_dir" >&2
			exit 1
		}
	done

	# Fork-owned kernel patches must have landed (see restore manifest).
	ls "$TARGET_DIR"/mosdns/patches/*-custom-*.patch >/dev/null 2>&1 || {
		echo "Missing fork-owned kernel patches in mosdns/patches/" >&2
		exit 1
	}
}

TARGET_DIR=""
TEMP_GIT_REPO_CREATED=0

[ "$#" -eq 1 ] || usage
require_file "$REMOVE_MANIFEST"
require_file "$RESTORE_MANIFEST"
validate_restore_paths

SOURCE_TARGET=$(CDPATH= cd -- "$1" && pwd)
[ -d "$SOURCE_TARGET" ] || {
	echo "Target directory does not exist: $SOURCE_TARGET" >&2
	exit 1
}

[ "$SOURCE_TARGET" != "$REPO_ROOT" ] || {
	echo "Target directory must differ from repo root: $SOURCE_TARGET" >&2
	exit 1
}

cleanup() {
	if [ "$TEMP_GIT_REPO_CREATED" = 1 ] && [ -n "$TARGET_DIR" ] && [ -d "$TARGET_DIR/.git" ]; then
		rm -rf "$TARGET_DIR/.git"
	fi
}

trap cleanup EXIT INT TERM

TARGET_DIR="$SOURCE_TARGET"

if ! git -C "$TARGET_DIR" rev-parse --show-toplevel > /dev/null 2>&1; then
	git -C "$TARGET_DIR" init -q
	TEMP_GIT_REPO_CREATED=1
fi

remove_upstream_paths
echo "[apply] cleanup removed paths"

restore_custom_paths
echo "[apply] restore custom paths"

validate_mosdns_customizations
echo "[apply] validate mosdns customizations"
