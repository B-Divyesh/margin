#!/bin/sh
# install.sh - put the `margin` command and an "Open with" entry into the user's own directories.
#
#   scripts/install.sh              copy the binary and the eye-tracking files
#   scripts/install.sh --link       link to this checkout instead, so a rebuild is live at once
#   scripts/install.sh --markdown   where nothing opens Markdown yet, let Margin open it on double click
#   scripts/install.sh --remove     take everything out again
#
# Written: $BIN/margin, $DATA/applications/margin.desktop, $DATA/icons/hicolor/scalable/apps/margin.svg and
# $DATA/icons/hicolor/<n>x<n>/apps/margin.png (16 to 512 px, drawn by design/logo.py); when native/ is built,
# also $BIN/margin-native and $DATA/applications/margin-native.desktop (README, section 13),
# with a copy install $DATA/margin/eyes/, and, only where needed, lines in $CONF/mimeapps.list (below).
# Nothing outside the home directory is touched. MARGIN_BIN names a binary other than target/release/margin.
#
# What opens a file on double click is not changed. Margin is offered under "Open with" for HTML,
# Markdown and plain text. A desktop entry that lists a file type can become what opens the type:
# when the type has no default, and also when only a parent type has one (Markdown is a kind of
# plain text, and GIO follows that; xdg-mime does not). So for each type the script reads what
# opens it, registers Margin, and reads again. Where the answer became Margin:
#   - a program opened the type before: that program is written into mimeapps.list as its default.
#     The line is printed and recorded in $DATA/margin/pinned-defaults; --remove deletes it again;
#   - nothing opened it before: the type is left out of Margin's entry. --markdown keeps Markdown.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
BIN=${XDG_BIN_HOME:-$HOME/.local/bin}
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
CONF=${XDG_CONFIG_HOME:-$HOME/.config}
bin=${MARGIN_BIN:-$here/target/release/margin}
desktop=$DATA/applications/margin.desktop
nbin=${MARGIN_NATIVE_BIN:-$here/native/target/release/margin-native}
ndesktop=$DATA/applications/margin-native.desktop
icon=$DATA/icons/hicolor/scalable/apps/margin.svg
sizes="16 22 24 32 48 64 128 256 512"
list=$CONF/mimeapps.list
pins=$DATA/margin/pinned-defaults
mode=copy; keep_md=0
for a in "$@"; do
	case "$a" in
		--link) mode=link ;; --remove) mode=remove ;; --markdown) keep_md=1 ;;
		*) echo "unknown option $a" >&2; exit 2 ;;
	esac
done
refresh() { command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$DATA/applications" || true; }
# What opens a type, by each of the two programs file managers ask. GIO's answer is printed in the user's language: ask in C.
gio_default() { command -v gio >/dev/null 2>&1 && LC_ALL=C gio mime "$1" 2>/dev/null | sed -n '1s/.*: \(.*\.desktop\)$/\1/p' || true; }
xdg_default() { command -v xdg-mime >/dev/null 2>&1 && xdg-mime query default "$1" 2>/dev/null || true; }
default_of() { d=$(gio_default "$1"); [ -n "$d" ] || d=$(xdg_default "$1"); printf '%s' "$d"; }
is_margin() { [ "$(gio_default "$1")" = margin.desktop ] || [ "$(xdg_default "$1")" = margin.desktop ]; }

# rewrite AWK-ARGUMENTS - pass the list through awk and write the result back in place, so a link to the file stays a link.
# The x keeps blank lines at the end, which a command substitution alone would drop.
rewrite() { new=$(awk "$@" "$list"; echo x); printf '%s' "${new%x}" > "$list"; }
# pin TYPE PROGRAM - make PROGRAM.desktop the default for TYPE: one line under the header of the defaults group,
# or, in a list without that group, the header and the line at its end
pin() {
	mkdir -p "$CONF" "$(dirname "$pins")"
	[ -e "$list" ] || { : > "$list"; echo "#created" >> "$pins"; }
	grep -q '^\[Default Applications\]' "$list" || echo "#group" >> "$pins"
	rewrite -v line="$1=$2" '{ print } /^\[Default Applications\]/ && !done { print line; done = 1 } END { if (!done) { print "[Default Applications]"; print line } }'
	echo "$1=$2" >> "$pins"
}
# unpin - delete the lines an earlier run wrote. Each is looked for in the defaults group only: the same text in another
# group is the reader's own. The group's header and the file go too, if that run added them and nothing else is in them.
unpin() {
	[ -f "$pins" ] || return 0
	if [ -f "$list" ]; then
		while IFS= read -r line; do
			case "$line" in '#'*) continue ;; esac
			rewrite -v line="$line" '/^\[/ { own = ($0 ~ /^\[Default Applications\]/) } own && $0 == line && !done { done = 1; next } { print }'
		done < "$pins"
		if grep -q '^#group$' "$pins" && [ "$(tail -n 1 "$list")" = "[Default Applications]" ]; then rewrite 'NR > 1 { print last } { last = $0 }'; fi
		if grep -q '^#created$' "$pins" && [ ! -s "$list" ]; then rm -f "$list"; fi
	fi
	rm -f "$pins"
}

if [ "$mode" = remove ]; then
	rm -f "$BIN/margin" "$desktop" "$icon" "$BIN/margin-native" "$ndesktop"
	for n in $sizes; do rm -f "$DATA/icons/hicolor/${n}x$n/apps/margin.png"; done
	rm -rf "$DATA/margin/eyes"
	unpin
	refresh
	echo "removed (documents' notes and the window's browser profile in $DATA/margin are kept)"
	exit 0
fi

if [ ! -x "$bin" ] && [ -z "${MARGIN_BIN:-}" ]; then (cd "$here" && cargo build --release); fi
[ -x "$bin" ] || { echo "$bin is missing" >&2; exit 1; }
mkdir -p "$BIN" "$DATA/applications" "$(dirname "$icon")"
rm -f "$BIN/margin"
if [ "$mode" = link ]; then
	ln -s "$bin" "$BIN/margin"                                 # the binary finds web/vendor/mediapipe beside its real location
else
	install -m 755 "$bin" "$BIN/margin"
	if [ -f "$here/web/vendor/mediapipe/face_landmarker.task" ]; then
		mkdir -p "$DATA/margin/eyes"
		cp -r "$here/web/vendor/mediapipe/." "$DATA/margin/eyes/"
	else
		echo "note: eye tracking files are missing; run 'npm install && npm run vendor', then install again" >&2
	fi
fi
install -m 644 "$here/share/margin.svg" "$icon"
for n in $sizes; do                                              # small sizes have their own drawing: crisp at 16 px
	mkdir -p "$DATA/icons/hicolor/${n}x$n/apps"
	install -m 644 "$here/share/icons/hicolor/${n}x$n/apps/margin.png" "$DATA/icons/hicolor/${n}x$n/apps/margin.png"
done

# The class a Wayland compositor reports for Margin's windows comes from the browser, so the program is asked for it.
# Without a browser there is no such class; "margin" is what an X11 window is given.
class=$("$bin" --wm-class 2>/dev/null) || class=margin

# write_entry TYPES - the desktop entry, offering Margin for the given file types
write_entry() {
	cat > "$desktop" <<END
[Desktop Entry]
Type=Application
Name=Margin
GenericName=Document reader
Comment=Read a document and ask Claude about it in place
Keywords=markdown;html;text;document;reader;claude;
Exec=$BIN/margin %f
Icon=margin
Terminal=false
Categories=Office;Viewer;
StartupWMClass=$class
END
	[ -n "${1# }" ] && echo "MimeType=$(printf '%s;' $1)" >> "$desktop"          # no line at all when no type is left
	refresh
}

all="text/html application/xhtml+xml text/markdown text/x-markdown text/plain"
rm -f "$desktop"; unpin; refresh
before=""; for t in $all; do before="$before$t=$(default_of "$t") "; done
write_entry "$all"
kept=""; dropped=""; pinned=""
for t in $all; do
	was=$(printf '%s' "$before" | tr ' ' '\n' | sed -n "s|^$t=||p")
	md=0; case "$t" in *markdown) md=1 ;; esac
	if ! command -v xdg-mime >/dev/null 2>&1 && ! command -v gio >/dev/null 2>&1; then
		if [ "$t" = text/html ] || { [ "$md" = 1 ] && [ "$keep_md" = 1 ]; }; then kept="$kept $t"; else dropped="$dropped $t"; fi      # cannot check: stay out
	elif ! is_margin "$t" || [ "$was" = margin.desktop ]; then kept="$kept $t"
	elif [ -n "$was" ]; then
		pin "$t" "$was"
		if is_margin "$t"; then dropped="$dropped $t"; else kept="$kept $t"; pinned="$pinned $t=$was"; fi
	elif [ "$md" = 1 ] && [ "$keep_md" = 1 ]; then kept="$kept $t"
	else dropped="$dropped $t"; fi
done
[ -n "$dropped" ] && write_entry "$kept"

# margin-native, when it is built. Its entry lists no file types, so it never changes what opens a file: it is
# offered in application launchers (fuzzel, rofi, a desktop's menu), and started with no file it opens the
# document read last.
if [ -x "$nbin" ]; then
	rm -f "$BIN/margin-native"
	if [ "$mode" = link ]; then ln -s "$nbin" "$BIN/margin-native"; else install -m 755 "$nbin" "$BIN/margin-native"; fi
	cat > "$ndesktop" <<END
[Desktop Entry]
Type=Application
Name=Margin Native
GenericName=Document reader
Comment=Margin's reader without a browser; with no file, the document read last
Keywords=margin;native;markdown;html;pdf;text;document;reader;claude;
Exec=$BIN/margin-native %f
Icon=margin
Terminal=false
Categories=Office;Viewer;
StartupWMClass=margin-native
END
	refresh
else
	rm -f "$ndesktop"
fi

echo "installed: $BIN/margin"
echo "           $desktop"
[ -x "$nbin" ] && echo "           $BIN/margin-native, $ndesktop"
echo "Open with: Margin is offered for:${kept:- no file type}"
for p in $pinned; do echo "           ${p%%=*} still opens with ${p#*=}: written as \"$p\" to $list"; done
for t in $dropped; do
	hint="Open them with: margin FILE"; case "$t" in *markdown) hint="Run with --markdown to accept that, or open them with: margin FILE" ;; esac
	echo "           not for $t: no default is set for it, so Margin would open such files on double click. $hint"
done
echo "window:    class $class (see README, section 1.2)"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "note: $BIN is not on PATH" >&2 ;; esac
