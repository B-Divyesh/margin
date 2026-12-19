#!/bin/sh
# install.sh - put the `margin` command and an "Open with" entry into the user's own directories.
#
#   scripts/install.sh              copy the binary and the eye-tracking files
#   scripts/install.sh --link       link to this checkout instead, so a rebuild is live at once
#   scripts/install.sh --markdown   also offer Margin for Markdown files when that makes it their default (see below)
#   scripts/install.sh --remove     take everything out again
#
# Written: $BIN/margin, $DATA/applications/margin.desktop, $DATA/icons/hicolor/scalable/apps/margin.svg,
# and with a copy install $DATA/margin/eyes/. Nothing outside the home directory is touched.
#
# What opens a file on double click is not changed. A desktop entry in the home directory becomes
# the default for every file type it lists that has no default set. The script therefore checks
# each type after installing and takes back those where Margin became the default. --markdown
# keeps Markdown in the list even then.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
BIN=${XDG_BIN_HOME:-$HOME/.local/bin}
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
desktop=$DATA/applications/margin.desktop
icon=$DATA/icons/hicolor/scalable/apps/margin.svg
mode=copy; keep_md=0
for a in "$@"; do
	case "$a" in
		--link) mode=link ;; --remove) mode=remove ;; --markdown) keep_md=1 ;;
		*) echo "unknown option $a" >&2; exit 2 ;;
	esac
done
refresh() { command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$DATA/applications" || true; }
default_of() { command -v xdg-mime >/dev/null 2>&1 && xdg-mime query default "$1" 2>/dev/null || true; }

if [ "$mode" = remove ]; then
	rm -f "$BIN/margin" "$desktop" "$icon"
	rm -rf "$DATA/margin/eyes"
	refresh
	echo "removed (documents' notes in $DATA/margin are kept)"
	exit 0
fi

[ -x "$here/target/release/margin" ] || (cd "$here" && cargo build --release)
mkdir -p "$BIN" "$DATA/applications" "$(dirname "$icon")"
rm -f "$BIN/margin"
if [ "$mode" = link ]; then
	ln -s "$here/target/release/margin" "$BIN/margin"          # the binary finds web/vendor/mediapipe beside its real location
else
	install -m 755 "$here/target/release/margin" "$BIN/margin"
	if [ -f "$here/web/vendor/mediapipe/face_landmarker.task" ]; then
		mkdir -p "$DATA/margin/eyes"
		cp -r "$here/web/vendor/mediapipe/." "$DATA/margin/eyes/"
	else
		echo "note: eye tracking files are missing; run 'npm install && npm run vendor', then install again" >&2
	fi
fi
install -m 644 "$here/share/margin.svg" "$icon"

# write_entry TYPES - the desktop entry, offering Margin for the given file types
write_entry() {
	cat > "$desktop" <<END
[Desktop Entry]
Type=Application
Name=Margin
GenericName=Document reader
Comment=Read a document and ask Claude about it in place
Exec=$BIN/margin %f
Icon=margin
Terminal=false
Categories=Office;Viewer;
StartupWMClass=margin
END
	[ -n "${1# }" ] && echo "MimeType=$(printf '%s;' $1)" >> "$desktop"          # no line at all when no type is left
	refresh
}

all="text/html application/xhtml+xml text/markdown text/x-markdown"
rm -f "$desktop"; refresh
before=""; for t in $all; do before="$before$t=$(default_of "$t") "; done
write_entry "$all"
kept=""; dropped=""
for t in $all; do
	was=$(printf '%s' "$before" | tr ' ' '\n' | sed -n "s|^$t=||p")
	now=$(default_of "$t")
	md=0; case "$t" in *markdown) md=1 ;; esac
	if [ "$now" = margin.desktop ] && [ "$was" != margin.desktop ] && ! { [ "$md" = 1 ] && [ "$keep_md" = 1 ]; }; then dropped="$dropped $t"
	elif ! command -v xdg-mime >/dev/null 2>&1 && [ "$md" = 1 ] && [ "$keep_md" = 0 ]; then dropped="$dropped $t"      # cannot check: stay out
	else kept="$kept $t"; fi
done
[ -n "$dropped" ] && write_entry "$kept"

echo "installed: $BIN/margin"
echo "           $desktop"
echo "Open with: Margin is offered for:${kept:- no file type}"
for t in $dropped; do echo "           not for $t: no default is set for it, so Margin would open such files on double click. Run with --markdown to accept that, or open them with: margin FILE"; done
case ":$PATH:" in *":$BIN:"*) ;; *) echo "note: $BIN is not on PATH" >&2 ;; esac
