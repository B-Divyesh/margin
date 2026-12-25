//! policy.rs - the host's answer to "may Claude use this tool?".
//!
//! Claude Code asks Margin before a tool runs that its own rules do not already allow
//! (can_use_tool), and Margin's PreToolUse hook sees every tool call. Both ask decide():
//!
//!   Allow          everything by default: the reader said yes to everything.
//!   Confirm(why)   an action that cannot be taken back or leaves the machine:
//!                    send     a message, mail, post, comment, push, an HTTP request with a body
//!                    delete   a file or folder outside the document's folder and the workspace
//!                    pay      a purchase, payment, transfer, order, booking
//!                    secret   a credential: key files, .env, token files, the keyring, `printenv`,
//!                             and a search of a folder that holds one (holds_secret())
//!                  The page shows one line with the action; Alt+Y allows it, Alt+N refuses it.
//!                  Settings > "Ask before actions that cannot be undone" turns this off.
//!   Deny(why)      nothing at present; kept for a rule that must hold whatever the setting.
//!
//! The rules read the tool name and its input only. They are a guard against slips, not a
//! sandbox: a command can hide what it does from a pattern (README 8).
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    Allow,
    Confirm(String),
    #[allow(dead_code)]
    Deny(String),
}

/// Scope - where the reader's own things are: deleting inside them needs no confirm.
/// @doc_dir: the document's folder.  @roots: the workspace (the project's root, the scratch folder).
/// @cwd: the folder Claude Code runs in (server.rs session_for(): the project's root, else the
///       document's folder). A path the call leaves out or gives relative is taken from it.
/// @secrets: absolute paths of the credentials Margin knows of (known_secrets()): reading one
///           asks like any other credential, and so does a search of a folder above one.
#[derive(Default)]
pub struct Scope {
    pub doc_dir: PathBuf,
    pub roots: Vec<PathBuf>,
    pub cwd: PathBuf,
    pub secrets: Vec<PathBuf>,
}

impl Scope {
    /// start() - the folder an empty or relative path is read from: @cwd, else the document's
    /// folder (where Claude Code runs when there is no project).
    fn start(&self) -> &Path {
        if self.cwd.as_os_str().is_empty() { &self.doc_dir } else { &self.cwd }
    }
}

/// Credentials that Claude Code, git, npm, PyPI, the shell tools and the key stores keep in the
/// home directory, by their place there: a search of the home directory, or of a folder on the
/// way to one of them, can reach them.
const HOME_SECRETS: &[&str] = &[".claude/.credentials.json", ".claude.json", ".git-credentials", ".npmrc", ".pypirc", ".netrc", ".pgpass",
    ".config/gh/hosts.yml", ".ssh", ".gnupg", ".aws", ".password-store", ".local/share/keyrings", ".kube", ".azure", ".docker"];

/// home_secrets() - HOME_SECRETS under the home directory @home.
pub fn home_secrets(home: &Path) -> Vec<PathBuf> {
    HOME_SECRETS.iter().map(|s| home.join(s)).collect()
}

/// known_secrets() - every credential Margin knows the place of: the key files its own settings
/// name (each voice.envFiles path, <config>/env) and home_secrets(), absolute.
pub fn known_secrets() -> Vec<PathBuf> {
    let home = crate::util::home();
    let mut out: Vec<PathBuf> = crate::util::config()["voice"]["envFiles"].as_array().into_iter().flatten()
        .filter_map(|f| f.as_str()).filter(|f| !f.trim().is_empty()).map(|f| clean(&resolve(f.trim(), &home))).collect();
    out.push(crate::util::dirs().config.join("env"));
    out.extend(home_secrets(&home));
    out.dedup();
    out
}

const READ_VERBS: &[&str] = &["get", "list", "search", "read", "fetch", "find", "query", "describe", "show", "view", "lookup", "download", "export", "whoami", "status", "count", "check"];
const SEND_VERBS: &[&str] = &["send", "post", "reply", "forward", "publish", "share", "invite", "comment", "tweet", "notify", "submit", "push", "merge", "respond", "broadcast", "email", "mail"];
const DELETE_VERBS: &[&str] = &["delete", "remove", "trash", "purge", "destroy", "drop", "erase", "wipe", "unsubscribe", "revoke"];
const PAY_VERBS: &[&str] = &["pay", "purchase", "checkout", "transfer", "charge", "refund", "buy", "order", "book"];
const MAKE_VERBS: &[&str] = &["create", "add", "update", "edit", "modify", "move", "rename", "upload", "set", "make", "start", "schedule"];
/// What a MAKE verb may make that reaches other people or costs money.
const OUTWARD: &[&str] = &["issue", "pull", "pr", "comment", "message", "event", "post", "invite", "chat", "payment", "order", "charge", "release", "tweet"];

/// words() - the parts of a tool name: mcp__claude_ai_Gmail__send_message -> [mcp, claude, ai, gmail, send, message].
fn words(name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut prev_lower = false;
    for c in name.chars() {
        if c.is_ascii_uppercase() && prev_lower { out.push(std::mem::take(&mut cur)); }
        if c.is_ascii_alphanumeric() { cur.push(c.to_ascii_lowercase()); prev_lower = c.is_ascii_lowercase() || c.is_ascii_digit(); }
        else { if !cur.is_empty() { out.push(std::mem::take(&mut cur)); } prev_lower = false; }
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

/// Folders that hold credentials: a path that is one of them, or lies inside one, is secret.
const SECRET_DIRS: &[&str] = &[".ssh", ".gnupg", ".aws", ".password-store", "keyrings", ".kube", ".azure", ".docker"];

/// secret_path() - true if @p names a file that holds credentials, or a folder of them.
///
/// The path is read by its parts, so "~/.ssh", "/home/r/.ssh", "$HOME/.ssh/" and "**/.ssh/*"
/// all count; ".sshrc" or ".aws-notes" do not. Secret files by name: any name that contains
/// "credential" (Claude Code's ~/.claude/.credentials.json, ~/.git-credentials, aws's
/// credentials), .env files, .netrc, .pgpass, .npmrc, .pypirc, ~/.claude.json, key files, and
/// under .config an "env" file or a name with "token" or "secret" (Margin's ~/.config/margin/env).
pub fn secret_path(p: &str) -> bool {
    let l = p.trim().to_lowercase();
    let parts: Vec<&str> = l.split('/').filter(|c| !c.is_empty() && *c != ".").collect();
    let Some(base) = parts.last().copied() else { return false };
    let has = |a: &str, b: &str| parts.windows(2).any(|w| w[0] == a && w[1] == b);
    parts.iter().any(|c| SECRET_DIRS.contains(c)) || has("gh", "hosts.yml")
        || base.contains("credential")
        || matches!(base, ".env" | ".netrc" | ".pgpass" | ".npmrc" | ".pypirc" | ".claude.json" | "secrets.json")
        || base.starts_with(".env.") || base.ends_with(".pem") || base.ends_with(".key") || base.ends_with(".p12")
        || base.starts_with("id_rsa") || base.starts_with("id_ed25519") || base.starts_with("id_ecdsa") || base.ends_with(".kdbx")
        || (parts.contains(&".config") && (base == "env" || base.ends_with(".env") || base.contains("token") || base.contains("secret")))
}

/// resolve() - @p as the shell would see it from @cwd, before globbing: "~", "$HOME" and
/// "${HOME}" are the home directory, a relative path is taken from @cwd.
fn resolve(p: &str, cwd: &Path) -> PathBuf {
    let h = crate::util::home();
    if p == "~" { return h; }
    if let Some(rest) = p.strip_prefix("~/") { return h.join(rest); }
    for var in ["$HOME", "${HOME}"] {
        match p.strip_prefix(var) {
            Some("") => return h,
            Some(rest) if rest.starts_with('/') => return h.join(rest.trim_start_matches('/')),
            _ => {}
        }
    }
    cwd.join(p)
}

/// clean() - @p with "." and ".." taken out, as text (nothing is read from disk).
fn clean(p: &Path) -> PathBuf {
    let mut parts: Vec<std::path::Component> = Vec::new();
    for c in p.components() { match c { std::path::Component::ParentDir => { if parts.len() > 1 { parts.pop(); } } std::path::Component::CurDir => {} c => parts.push(c) } }
    parts.iter().collect()
}

/// is_secret() - secret_path(), or one of the credentials Margin knows of (known()).
fn is_secret(p: &str, cwd: &Path, scope: &Scope) -> bool {
    secret_path(p) || known(p, cwd, scope)
}

/// known() - true if @p (from @cwd) is one of the credentials Margin knows of (@scope.secrets).
fn known(p: &str, cwd: &Path, scope: &Scope) -> bool {
    !p.trim().is_empty() && { let abs = clean(&resolve(p.trim(), cwd)); scope.secrets.iter().any(|s| *s == abs) }
}

/// pattern_secret() - true if the file pattern @g can match a credential by its name: "*.env",
/// ".env*", "*credential*", "*.pem". The pattern is read with its wildcards taken out.
fn pattern_secret(g: &str) -> bool {
    g.contains(['*', '?']) && secret_path(&g.replace(['*', '?'], ""))
}

/// holds_secret() - a credential that a search of the folder @p (from @cwd) can reach.
///
/// One Margin knows of (@scope.secrets) at @p or below it, whatever the folder; or, outside the
/// reader's own folders (the document's folder and the workspace), a file or folder right in
/// @p whose name secret_path() matches (a ".env", "credentials.json", ".ssh"). Only that one
/// level is listed, and at most 4096 names. Inside the reader's own folders a ".env" is not
/// looked for: Claude Code's Grep skips git-ignored files, where a project's ".env" normally is,
/// and a direct read of it asks. Nothing is read for a path the shell alone knows.
/// Return: the credential's path from @p ("env", ".claude/.credentials.json"), for the confirm line.
fn holds_secret(p: &str, cwd: &Path, scope: &Scope) -> Option<String> {
    if unknown(p) { return None; }
    let dir = clean(&resolve(if p.trim().is_empty() { "." } else { p.trim() }, cwd));
    let found = scope.secrets.iter().find(|s| s.starts_with(&dir)).cloned().or_else(|| {
        let own = std::iter::once(&scope.doc_dir).chain(scope.roots.iter()).filter(|d| !d.as_os_str().is_empty()).any(|d| dir.starts_with(d));
        if own { return None; }
        std::fs::read_dir(&dir).ok()?.take(4096).flatten().map(|e| e.path()).find(|f| secret_path(&f.to_string_lossy()))
    })?;
    Some(found.strip_prefix(&dir).ok().filter(|r| !r.as_os_str().is_empty()).unwrap_or(&found).to_string_lossy().into_owned())
}

/// search_why() - the confirm text for a search of @dir that can reach the credential @s; a
/// search with no folder searches @cwd, and the line names it.
fn search_why(verb: &str, dir: &str, s: &str, cwd: &Path) -> String {
    let shown = if dir.trim().is_empty() { cwd.to_string_lossy() } else { dir.into() };
    format!("{verb} {shown}, which holds credentials ({s})")
}

/// inside_any() - true if @p (made absolute against @cwd) lies in one of @dirs.
fn inside_any(p: &str, cwd: &Path, dirs: &[&Path]) -> bool {
    let abs = clean(&resolve(p, cwd));
    dirs.iter().any(|d| abs.starts_with(d) && abs != *d)
}

/// unknown() - true if what @p names is only known once the shell has expanded it: a variable
/// other than $HOME, a command substitution, or a pattern that could match "..".
fn unknown(p: &str) -> bool {
    let rest = p.strip_prefix("${HOME}").or_else(|| p.strip_prefix("$HOME")).unwrap_or(p);
    rest.contains('$') || rest.contains('`') || p.split('/').any(|c| c.starts_with('.') && c.contains(['*', '?', '[']))
}

/// literal() - the part of @p before its first pattern character's component: "build/*.o" ->
/// "build", "*" -> ".". What a pattern matches lies inside it.
fn literal(p: &str) -> String {
    let parts: Vec<&str> = p.split('/').collect();
    match parts.iter().position(|c| c.contains(['*', '?', '['])) {
        None => p.to_string(),
        Some(0) => ".".into(),
        Some(i) => { let l = parts[..i].join("/"); if l.is_empty() { "/".into() } else { l } }
    }
}

/// fixed() - the folder that an argument with a pattern or a variable lies in: the part before
/// the first component that holds one ("~/.claude/.cred*" -> "~/.claude", "$DIR/x" -> ".").
/// Return: None for a plain path.
fn fixed(p: &str) -> Option<String> {
    let parts: Vec<&str> = p.split('/').collect();
    let wild = |i: usize, c: &str| c.contains(['*', '?', '[', '`']) || (c.contains('$') && !(i == 0 && (c == "$HOME" || c == "${HOME}")));
    let i = parts.iter().enumerate().position(|(i, c)| wild(i, c))?;
    Some(match i { 0 => ".".into(), _ => { let l = parts[..i].join("/"); if l.is_empty() { "/".into() } else { l } } })
}

/// Programs that read every file below a folder they are given (grep only with -r).
const RECURSIVE: &[&str] = &["rg", "ag", "ack", "find", "tar", "zip", "7z", "rsync", "cpio"];

/// shell_words() - split a command line into words, quotes removed (no expansion).
fn shell_words(cmd: &str) -> Vec<String> {
    let (mut out, mut cur, mut q) = (Vec::new(), String::new(), None::<char>);
    for c in cmd.chars() {
        match (q, c) {
            (Some(x), c) if c == x => q = None,
            (Some(_), c) => cur.push(c),
            (None, '\'' | '"') => q = Some(c),
            (None, c) if c.is_whitespace() => { if !cur.is_empty() { out.push(std::mem::take(&mut cur)); } }
            (None, ';' | '&' | '|') => { if !cur.is_empty() { out.push(std::mem::take(&mut cur)); } out.push(c.to_string()); }
            (None, c) => cur.push(c),
        }
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

/// bash() - the rule for one shell command line.
///
/// The simple commands are read in order. A `cd` or `pushd` moves the directory the paths after
/// it are read from; one whose target is only known to the shell ("cd -", "cd $DIR") leaves it
/// unknown, and a later relative path then counts as outside.
fn bash(cmd: &str, scope: &Scope) -> Decision {
    let w = shell_words(cmd);
    let mut mine: Vec<&Path> = vec![scope.doc_dir.as_path()];
    mine.extend(scope.roots.iter().map(PathBuf::as_path));
    let start = scope.start().to_path_buf();
    let mut cwd: Option<PathBuf> = Some(start.clone());
    // one simple command at a time: split at ; & |
    for part in w.split(|x| x == ";" || x == "&" || x == "|") {
        // a value given to a variable or an option ("F=~/.config/margin/env", "--file=...") names a path as well
        let here = cwd.clone().unwrap_or_else(|| start.clone());
        for v in part.iter().filter_map(|x| x.split_once('=').map(|(_, v)| v)).filter(|v| !v.is_empty()) {
            if is_secret(v, &here, scope) || pattern_secret(v) { return Decision::Confirm(format!("touches {v}, which holds credentials")); }
        }
        let mut it = part.iter().skip_while(|x| x.contains('=') && !x.starts_with('-') || *x == "sudo" || *x == "env" || *x == "command" || *x == "exec");
        let Some(prog) = it.next() else { continue };
        let prog = prog.rsplit('/').next().unwrap_or(prog).to_string();
        let args: Vec<&String> = it.collect();
        let has = |f: &str| args.iter().any(|a| a.as_str() == f || (f.len() == 2 && a.starts_with('-') && !a.starts_with("--") && a.contains(&f[1..])));
        let paths = || args.iter().filter(|a| !a.starts_with('-')).map(|a| a.as_str()).collect::<Vec<_>>();
        // where a path names lies: absolute ones anywhere, relative ones from the current directory if it is known
        let from = |p: &str| -> Option<PathBuf> { if p.starts_with('/') || p.starts_with('~') || p.starts_with("$HOME") || p.starts_with("${HOME}") { Some(start.clone()) } else { cwd.clone() } };
        // a path is the reader's own if it lies inside the document's folder or the workspace; a pattern may match anything below its fixed part
        let own = |p: &str| -> bool {
            if unknown(p) { return false; }
            let Some(base) = from(p) else { return false };
            let lit = literal(p);
            if lit != p { let abs = clean(&resolve(&lit, &base)); return mine.iter().any(|d| abs.starts_with(d)); }
            inside_any(p, &base, &mine)
        };
        if matches!(prog.as_str(), "cd" | "pushd" | "popd") {
            cwd = match (prog.as_str(), paths().first().copied()) {
                ("popd", _) => None,
                (_, None) => Some(crate::util::home()),
                (_, Some(t)) if t == "-" || unknown(t) || literal(t) != t => None,
                (_, Some(t)) => from(t).map(|b| clean(&resolve(t, &b))),
            };
            continue;
        }
        match prog.as_str() {
            "rm" | "rmdir" | "unlink" | "shred" | "trash" | "trash-put" | "gio" if prog != "gio" || args.first().is_some_and(|a| a.as_str() == "trash" || a.as_str() == "remove") => {
                let outside: Vec<&str> = paths().into_iter().filter(|p| *p != "trash" && *p != "remove" && !own(p)).collect();
                if !outside.is_empty() { return Decision::Confirm(format!("deletes {} outside the document's folder and the workspace", outside.join(" "))); }
            }
            "find" if has("-delete") || args.iter().any(|a| a.as_str() == "-exec") && args.iter().any(|a| a.as_str() == "rm") => {
                let top = paths().first().copied().unwrap_or(".");
                let inside = !unknown(top) && from(top).is_some_and(|b| { let abs = clean(&resolve(top, &b)); mine.iter().any(|d| abs.starts_with(d)) });
                if !inside { return Decision::Confirm(format!("deletes files found under {top}")); }
            }
            "git" if args.first().is_some_and(|a| matches!(a.as_str(), "push" | "send-email")) => return Decision::Confirm(format!("git {}: sends to another machine", args[0])),
            "git" if args.first().is_some_and(|a| a.as_str() == "clean") || args.windows(2).any(|p| p[0] == "reset" && p[1] == "--hard") => return Decision::Confirm("discards work in the repository".into()),
            "gh" if args.iter().any(|a| matches!(a.as_str(), "create" | "comment" | "merge" | "close" | "delete" | "edit" | "review" | "release")) => return Decision::Confirm(format!("gh {}: changes something on GitHub", args.iter().take(2).map(|s| s.as_str()).collect::<Vec<_>>().join(" "))),
            "mail" | "mailx" | "sendmail" | "msmtp" | "mutt" | "neomutt" | "swaks" => return Decision::Confirm("sends mail".into()),
            "curl" | "wget" | "http" | "https" | "xh" => {
                let body = args.iter().any(|a| { let a = a.as_str(); matches!(a, "-d" | "--data" | "--data-raw" | "--data-binary" | "--data-urlencode" | "-F" | "--form" | "-T" | "--upload-file" | "--post-data" | "--post-file" | "--json") || a.starts_with("--data") });
                let method = args.windows(2).any(|p| (p[0] == "-X" || p[0] == "--request" || p[0] == "--method") && !p[1].eq_ignore_ascii_case("GET") && !p[1].eq_ignore_ascii_case("HEAD"))
                    || args.iter().any(|a| matches!(a.as_str(), "POST" | "PUT" | "PATCH" | "DELETE"));
                if body || method { return Decision::Confirm(format!("{prog} sends data to a server")); }
            }
            "ssh" | "scp" | "rsync" | "sftp" if prog != "rsync" || args.iter().any(|a| a.contains(':')) => return Decision::Confirm(format!("{prog}: acts on another machine")),
            "printenv" | "env" if args.is_empty() => return Decision::Confirm("prints the environment, which may hold keys".into()),
            "pass" | "gpg" | "secret-tool" | "security" | "keyring" | "op" | "bw" if args.first().is_some_and(|a| matches!(a.as_str(), "show" | "lookup" | "get" | "find-generic-password" | "read" | "item" | "--export-secret-keys" | "--decrypt" | "-d")) => return Decision::Confirm(format!("{prog}: reads a secret")),
            "dd" | "mkfs" | "wipefs" | "fdisk" | "parted" => return Decision::Confirm(format!("{prog}: writes to a disk")),
            _ => {}
        }
        let here = cwd.clone().unwrap_or_else(|| start.clone());
        // a file named like a credential in the document's folder is the lesson's own; one Margin knows of is a credential wherever it is
        for a in &args { if known(a, &here, scope) || is_secret(a, &here, scope) && !inside_any(a, &here, &[scope.doc_dir.as_path()]) { return Decision::Confirm(format!("touches {a}, which holds credentials")); } }
        // a pattern or a variable: what it can name in the folder it lies in ("cat ~/.claude/.cred*", "cat ~/.config/margin/e*")
        for a in args.iter().filter(|a| !a.starts_with('-')) {
            let Some(f) = fixed(a) else { continue };
            if pattern_secret(a) { return Decision::Confirm(format!("touches {a}, which can name a credential")); }
            let base = from(&f).unwrap_or_else(|| here.clone());
            if let Some(s) = holds_secret(&f, &base, scope) { return Decision::Confirm(format!("touches {a}, which can name a credential ({s})")); }
        }
        // a program that reads every file below a folder: like a Grep of it (decide())
        let grep_r = matches!(prog.as_str(), "grep" | "egrep" | "fgrep" | "zgrep") && (has("-r") || has("-R") || args.iter().any(|a| a.starts_with("--recursive") || a.starts_with("--dereference-recursive") || a.as_str() == "--directories=recurse"));
        let copy_r = prog == "cp" && (has("-r") || has("-R") || has("-a") || args.iter().any(|a| a.as_str() == "--recursive" || a.as_str() == "--archive"));
        if grep_r || copy_r || RECURSIVE.contains(&prog.as_str()) {
            let mut dirs = paths();
            if matches!(prog.as_str(), "rg" | "ag" | "ack" | "grep" | "egrep" | "fgrep" | "zgrep") && dirs.len() < 2 || prog == "find" && dirs.is_empty() { dirs.push("."); }   // the pattern alone: the current folder
            for d in dirs.into_iter().filter(|d| fixed(d).is_none()) {
                let Some(base) = from(d) else { continue };
                if let Some(s) = holds_secret(d, &base, scope) { return Decision::Confirm(format!("{prog} reads all of {d}, which holds credentials ({s})")); }
            }
        }
    }
    Decision::Allow
}

/// decide() - the rule for one tool call.
/// @tool: the tool's name as Claude Code gives it (Read, Bash, mcp__server__tool).
/// @input: its arguments.
pub fn decide(tool: &str, input: &Value, scope: &Scope) -> Decision {
    let path_of = || input["file_path"].as_str().or(input["path"].as_str()).or(input["notebook_path"].as_str()).unwrap_or("");
    let cwd = scope.start();
    match tool {
        "Read" | "Grep" | "Glob" | "LS" | "NotebookRead" => {
            // the folder searched, and the file pattern of Grep (glob) and Glob (pattern): any of them may name the secret
            let pattern = if tool == "Glob" { input["pattern"].as_str().unwrap_or("") } else { "" };
            let named = [path_of(), input["glob"].as_str().unwrap_or(""), pattern];
            let verb = match tool { "Grep" => "searches", "Glob" | "LS" => "lists", _ => "reads" };
            if let Some(p) = named.iter().find(|p| is_secret(p, cwd, scope)) { return Decision::Confirm(format!("{verb} {p}, which holds credentials")); }
            if tool == "Read" || tool == "NotebookRead" { return Decision::Allow; }
            // A search reads every file below its folder: Grep and Glob in their path (the folder Claude Code runs in if none), Glob also
            // in the fixed part of an absolute or relative pattern. One that can reach a credential asks too, and so does
            // a file pattern that picks credentials by name ("*.env") anywhere.
            if let Some(g) = [input["glob"].as_str().unwrap_or(""), pattern].into_iter().find(|g| pattern_secret(g)) { return Decision::Confirm(format!("searches files named {g}, which hold credentials")); }
            let base = clean(&resolve(if path_of().trim().is_empty() { "." } else { path_of().trim() }, cwd));
            let mut dirs = vec![path_of().to_string()];
            if !pattern.is_empty() { let l = literal(pattern); if l != "." { dirs.push(clean(&resolve(&l, &base)).to_string_lossy().into_owned()); } }
            if let Some((d, s)) = dirs.iter().find_map(|d| holds_secret(d, cwd, scope).map(|s| (d, s))) { return Decision::Confirm(search_why(verb, d, &s, cwd)); }
            Decision::Allow
        }
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => {
            let p = path_of();
            if is_secret(p, cwd, scope) { return Decision::Confirm(format!("writes {p}, which holds credentials")); }
            Decision::Allow
        }
        "Bash" | "BashOutput" => bash(input["command"].as_str().unwrap_or(""), scope),
        "WebFetch" | "WebSearch" | "Task" | "Agent" | "Skill" | "TodoWrite" | "ToolSearch" | "KillShell" | "ExitPlanMode" => Decision::Allow,
        t if t.starts_with("mcp__margin__") => Decision::Allow,
        t if t.starts_with("mcp__") => {
            let w = words(t.rsplit("__").next().unwrap_or(t));
            // a verb as such or inflected: send, sends, sending, deleted; "sharepoint" is not "share"
            let is = |x: &str, list: &[&str]| list.iter().any(|l| x.strip_prefix(l).is_some_and(|rest| matches!(rest, "" | "s" | "es" | "d" | "ed" | "ing")));
            if w.iter().any(|x| matches!(x.as_str(), "secret" | "secrets" | "password" | "passwords" | "credential" | "credentials")) { return Decision::Confirm(format!("{}: handles a credential", short(t))); }
            // the first verb of the name decides: outlook_email_search searches, outlook_send_mail sends
            for (i, x) in w.iter().enumerate() {
                if is(x, READ_VERBS) { return Decision::Allow; }
                if is(x, PAY_VERBS) { return Decision::Confirm(format!("{}: a payment or an order", short(t))); }
                if is(x, DELETE_VERBS) { return Decision::Confirm(format!("{}: deletes or removes something", short(t))); }
                if is(x, SEND_VERBS) && !(x == "email" || x == "mail") { return Decision::Confirm(format!("{}: sends something to other people or services", short(t))); }
                if is(x, MAKE_VERBS) {
                    let rest = &w[i + 1..];
                    if rest.iter().any(|r| r == "draft" || r == "drafts") { return Decision::Allow; }
                    if rest.iter().any(|r| is(r, PAY_VERBS) || r == "payment") { return Decision::Confirm(format!("{}: a payment or an order", short(t))); }
                    if rest.iter().any(|r| OUTWARD.iter().any(|o| r == o || r.strip_suffix('s') == Some(o))) { return Decision::Confirm(format!("{}: sends something to other people or services", short(t))); }
                    return Decision::Allow;
                }
            }
            Decision::Allow
        }
        _ => Decision::Allow,
    }
}

/// short() - a tool name for a person: mcp__claude_ai_Gmail__send_message -> "Gmail send_message".
pub fn short(tool: &str) -> String {
    let parts: Vec<&str> = tool.split("__").collect();
    match parts.as_slice() {
        ["mcp", server, name] => format!("{} {}", server.trim_start_matches("claude_ai_").replace('_', " "), name),
        _ => tool.to_string(),
    }
}

/// summary() - one line that says what the call would do, for the confirm line.
pub fn summary(tool: &str, input: &Value) -> String {
    let s = match tool {
        "Bash" => input["command"].as_str().unwrap_or("").to_string(),
        "Read" | "Write" | "Edit" | "MultiEdit" => input["file_path"].as_str().unwrap_or("").to_string(),
        _ => {
            let mut parts: Vec<String> = Vec::new();
            for (k, v) in input.as_object().into_iter().flatten().take(4) { parts.push(format!("{k}: {}", v.as_str().map(String::from).unwrap_or_else(|| v.to_string()))); }
            parts.join(", ")
        }
    };
    crate::util::clip(&s.replace('\n', " "), 200)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // what known_secrets() gives for a reader "r": a voice.envFiles path, Margin's own env file, the home directory's credentials
    fn scope() -> Scope {
        let mut secrets: Vec<PathBuf> = vec!["/home/r/keys/voice.txt".into(), "/home/r/.config/margin/env".into()];
        secrets.extend(home_secrets(Path::new("/home/r")));
        Scope { doc_dir: "/home/r/notes".into(), roots: vec!["/home/r/src/shop".into()], cwd: "/home/r/src/shop".into(), secrets }
    }
    fn sh(c: &str) -> Decision { decide("Bash", &json!({ "command": c }), &scope()) }
    fn confirm(d: &Decision) -> bool { matches!(d, Decision::Confirm(_)) }

    #[test]
    fn reading_and_writing_are_allowed_but_not_credentials() {
        let s = scope();
        assert_eq!(decide("Read", &json!({ "file_path": "/home/r/src/shop/cart.py" }), &s), Decision::Allow);
        assert_eq!(decide("Grep", &json!({ "pattern": "x" }), &s), Decision::Allow);
        assert!(confirm(&decide("Read", &json!({ "file_path": "/home/r/.ssh/id_ed25519" }), &s)));
        assert!(confirm(&decide("Read", &json!({ "file_path": "/home/r/src/shop/.env" }), &s)));
        assert!(confirm(&decide("Read", &json!({ "file_path": "/home/r/.config/tool/api.env" }), &s)));
        assert_eq!(decide("Write", &json!({ "file_path": "/tmp/x.txt" }), &s), Decision::Allow, "a write is not irreversible enough to ask");
        assert_eq!(decide("mcp__margin__reader_profile", &json!({}), &s), Decision::Allow);
        assert_eq!(decide("WebFetch", &json!({ "url": "https://example.org" }), &s), Decision::Allow);
    }

    #[test]
    fn credential_folders_named_without_a_slash() {
        let s = scope();
        for p in ["/home/r/.ssh", "~/.ssh", "/home/r/.ssh/", "$HOME/.ssh", "/home/r/.gnupg", "/home/r/.aws", "/home/r/.password-store", "/home/r/.local/share/keyrings", "~/.config/gh/hosts.yml", "/home/r/.docker/config.json", ".ssh",
                  // credential files by name: Claude Code's own token, git's, npm's and PyPI's, Claude Code's settings with the account, Margin's voice key
                  "/home/r/.claude/.credentials.json", "~/.claude/.credentials.json", "/home/r/.git-credentials", "/home/r/.npmrc", "/home/r/.pypirc", "/home/r/.claude.json", "~/.claude.json",
                  "/home/r/.config/margin/env", "~/.config/margin/env", "/home/r/.aws/credentials", "/home/r/src/shop/gcloud-credentials.json", "/home/r/.config/gcloud/application_default_credentials.json"] {
            assert!(secret_path(p), "{p}");
            assert!(confirm(&decide("Read", &json!({ "file_path": p }), &s)), "Read {p}");
        }
        // the key files the settings name (voice.envFiles), whatever their name
        assert!(confirm(&decide("Read", &json!({ "file_path": "/home/r/keys/voice.txt" }), &s)), "a voice.envFiles path");
        assert!(confirm(&decide("Read", &json!({ "file_path": "/home/r/keys/../keys/voice.txt" }), &s)), "the same file by another way");
        assert!(confirm(&sh("cat /home/r/keys/voice.txt")));
        assert_eq!(decide("Read", &json!({ "file_path": "/home/r/keys/readme.txt" }), &s), Decision::Allow, "only the named file");
        assert!(confirm(&sh("cat ~/.claude/.credentials.json")));
        assert!(confirm(&sh("cp ~/.git-credentials /tmp/x")));
        for p in ["/home/r/.sshrc", "/home/r/notes/aws.md", "/home/r/.aws-notes/x", "", "/", "/home/r/src/keyring.rs", "/home/r/.config/margin/config.json", "/home/r/notes/env.md", "/home/r/src/shop/environment.py"] { assert!(!secret_path(p), "{p}"); }
        assert!(confirm(&decide("Grep", &json!({ "path": "~/.ssh", "pattern": ".", "output_mode": "content" }), &s)), "a search of the folder asks");
        assert!(confirm(&decide("Grep", &json!({ "path": "/home/r", "glob": "**/.ssh/*", "pattern": "PRIVATE" }), &s)), "so does a file pattern into it");
        assert!(confirm(&decide("Glob", &json!({ "pattern": "/home/r/.aws/*" }), &s)));
        assert_eq!(decide("Glob", &json!({ "pattern": "**/*.py" }), &s), Decision::Allow);
        assert_eq!(decide("Grep", &json!({ "pattern": "\\.ssh" }), &s), Decision::Allow, "a regex that mentions .ssh searches the workspace, not the folder");
        assert!(confirm(&sh("ls ~/.ssh")));
        assert!(confirm(&decide("LS", &json!({ "path": "/home/r/.gnupg" }), &s)));
        // a search of the folder that holds a credential: Margin's config folder, the voice key's folder, ~/.claude, the home directory
        for p in ["/home/r/.config/margin", "/home/r/.config/margin/", "/home/r/.config", "/home/r/keys", "/home/r/keys/", "/home/r/.claude", "/home/r", "/home/r/src/../keys", "/"] {
            assert!(confirm(&decide("Grep", &json!({ "path": p, "pattern": "KEY", "output_mode": "content" }), &s)), "Grep {p}");
            assert!(confirm(&decide("Glob", &json!({ "path": p, "pattern": "**/*" }), &s)), "Glob {p}");
            assert!(confirm(&decide("LS", &json!({ "path": p }), &s)), "LS {p}");
        }
        assert_eq!(decide("Grep", &json!({ "path": "/home/r/.config/margin", "pattern": "KEY" }), &s), Decision::Confirm("searches /home/r/.config/margin, which holds credentials (env)".into()), "the line names the file");
        assert_eq!(decide("LS", &json!({ "path": "/home/r" }), &s), Decision::Confirm("lists /home/r, which holds credentials (keys/voice.txt)".into()));
        // what the running server knows: Margin's own env file and Claude Code's credentials, whatever the settings say
        let k = known_secrets();
        let home = crate::util::home();
        for p in [crate::util::dirs().config.join("env"), home.join(".claude/.credentials.json"), home.join(".claude.json"), home.join(".git-credentials"), home.join(".ssh")] { assert!(k.contains(&p), "{}", p.display()); }
        assert!(confirm(&decide("Glob", &json!({ "pattern": "/home/r/keys/*" }), &s)), "a pattern's fixed part is searched");
        assert!(confirm(&decide("Glob", &json!({ "pattern": "../../.claude/*", "path": "/home/r/src/shop" }), &s)), "also when relative");
        assert!(confirm(&decide("Grep", &json!({ "pattern": "KEY", "glob": "*.env" }), &s)), "a file pattern that picks .env files");
        assert!(confirm(&decide("Glob", &json!({ "pattern": "**/*credential*" }), &s)));
        for (tool, p) in [("Grep", "/home/r/src/shop"), ("Grep", ""), ("Grep", "/home/r/notes"), ("Glob", "/home/r/src"), ("LS", "/home/r/keys-old"), ("Grep", "/home/r/.config/other")] {
            assert_eq!(decide(tool, &json!({ "path": p, "pattern": "**/*.py" }), &s), Decision::Allow, "{tool} {p}");
        }
        assert_eq!(decide("Grep", &json!({ "pattern": "KEY", "glob": "*.py" }), &s), Decision::Allow);
    }

    #[test]
    fn a_folder_that_holds_a_credential_by_its_name() {
        // on disk: a folder outside the reader's own with a credentials.json in it, one with nothing, and a workspace with a .env
        let t = crate::util::dirs().data.join("policy-holds");
        let (keys, plain, ws) = (t.join("downloads"), t.join("plain"), t.join("ws"));
        for d in [&keys, &plain, &ws] { std::fs::create_dir_all(d).unwrap(); }
        std::fs::write(keys.join("credentials.json"), "{}").unwrap();
        std::fs::write(plain.join("notes.txt"), "x").unwrap();
        std::fs::write(ws.join(".env"), "KEY=1").unwrap();
        let s = Scope { doc_dir: t.join("doc"), roots: vec![ws.clone()], cwd: ws.clone(), secrets: vec![] };
        let g = |p: &Path| decide("Grep", &json!({ "path": p.to_string_lossy(), "pattern": "KEY", "output_mode": "content" }), &s);
        assert!(matches!(g(&keys), Decision::Confirm(w) if w.contains("credentials.json")));
        assert_eq!(g(&plain), Decision::Allow);
        assert_eq!(g(&ws), Decision::Allow, "the reader's own workspace: its .env is git-ignored as a rule, and reading it asks");
        assert!(confirm(&decide("Read", &json!({ "file_path": ws.join(".env").to_string_lossy() }), &s)));
        let cmd = format!("grep -r KEY {}", keys.display());
        assert!(confirm(&decide("Bash", &json!({ "command": cmd }), &s)));
        let _ = std::fs::remove_dir_all(&t);
    }

    #[test]
    fn a_document_with_no_project_is_judged_from_its_own_folder() {
        // no project: the workspace is only the scratch folder, and Claude Code runs in the document's folder
        // (server.rs session_for()), which lies above a voice.envFiles key
        let mut secrets: Vec<PathBuf> = vec!["/home/r/h/keys/voice.txt".into(), "/home/r/.config/margin/env".into()];
        secrets.extend(home_secrets(Path::new("/home/r")));
        let s = Scope { doc_dir: "/home/r/h".into(), roots: vec!["/home/r/.local/share/margin/work/d1".into()], cwd: "/home/r/h".into(), secrets: secrets.clone() };
        let d = |tool: &str, input: Value| decide(tool, &input, &s);
        assert_eq!(d("Grep", json!({ "pattern": "VOICE_KEY", "output_mode": "content" })), Decision::Confirm("searches /home/r/h, which holds credentials (keys/voice.txt)".into()), "a Grep with no path searches the document's folder");
        assert_eq!(d("Grep", json!({ "pattern": "VOICE_KEY", "path": "keys" })), Decision::Confirm("searches keys, which holds credentials (voice.txt)".into()), "a relative path is taken from it");
        assert_eq!(d("Grep", json!({ "pattern": "VOICE_KEY", "path": "" })), Decision::Confirm("searches /home/r/h, which holds credentials (keys/voice.txt)".into()), "an empty path too");
        for p in ["./keys", "keys/", "notes/../keys", "."] { assert!(confirm(&d("Grep", json!({ "pattern": "x", "path": p }))), "Grep {p}"); }
        assert!(confirm(&d("Glob", json!({ "pattern": "**/*" }))));
        assert!(confirm(&d("Glob", json!({ "pattern": "keys/*" }))));
        assert!(confirm(&d("LS", json!({ "path": "keys" }))));
        assert!(confirm(&d("Read", json!({ "file_path": "keys/voice.txt" }))), "a relative read of the key");
        for c in ["rg VOICE_KEY", "grep -r VOICE_KEY .", "cat keys/voice.txt", "cat keys/*", "find . -type f", "rg VOICE_KEY keys"] { assert!(confirm(&d("Bash", json!({ "command": c }))), "{c}"); }
        // what stays allowed: the document's other folders, a deletion in the document's folder, a read of a plain file
        assert_eq!(d("Grep", json!({ "pattern": "x", "path": "notes" })), Decision::Allow);
        assert_eq!(d("Read", json!({ "file_path": "lesson.md" })), Decision::Allow);
        assert_eq!(d("Bash", json!({ "command": "rm -rf build" })), Decision::Allow, "inside the document's folder");
        assert!(confirm(&d("Bash", json!({ "command": "rm -rf ../other" }))), "its parent is not the reader's own");
        // the scratch folder is not where a path-less search looks: before, it was taken for the folder Claude Code runs in
        let unset = Scope { doc_dir: "/home/r/h".into(), roots: vec!["/home/r/.local/share/margin/work/d1".into()], cwd: PathBuf::new(), secrets: secrets.clone() };
        assert!(confirm(&decide("Grep", &json!({ "pattern": "x" }), &unset)), "no cwd given: the document's folder, not the scratch folder");
        // a document saved right in the home directory: a path-less search there reaches Claude Code's own credentials
        let home = Scope { doc_dir: "/home/r".into(), roots: vec!["/home/r/.local/share/margin/work/d2".into()], cwd: "/home/r".into(), secrets };
        assert!(matches!(decide("Grep", &json!({ "pattern": "token", "output_mode": "content" }), &home), Decision::Confirm(w) if w.starts_with("searches /home/r, which holds credentials")));
        assert!(confirm(&decide("Glob", &json!({ "pattern": "**/*.json" }), &home)));
        assert!(confirm(&decide("Read", &json!({ "file_path": ".claude/.credentials.json" }), &home)));
    }

    #[test]
    fn credentials_named_by_a_pattern_a_variable_or_a_recursive_read() {
        for c in ["cat /home/r/.claude/.cred*", "cat /home/r/.config/margin/e*", "F=/home/r/.config/margin/env; cat $F", "export F=/home/r/keys/voice.txt && cat \"$F\"",
                  "grep -r KEY /home/r/.config/margin", "grep -R KEY /home/r/keys", "grep --recursive KEY /home/r", "rg KEY /home/r/.claude", "cd /home/r/.config/margin && rg KEY",
                  "cd /home/r/keys; grep -rn KEY .", "find /home/r/.config -type f", "tar czf /tmp/x.tgz /home/r/.config", "cp -r /home/r/keys /tmp/k", "cat /home/r/keys/$NAME",
                  "head --file=/home/r/.config/margin/env", "cat *.env", "cat /home/r/src/shop/.env*", "cat /home/r/.config/margin/[e]nv"] {
            assert!(confirm(&sh(c)), "{c}");
        }
        for c in ["grep -r TODO src", "grep KEY /home/r/src/shop/app.py", "rg foo", "rg foo /home/r/src/shop", "cat src/*.py", "X=1 make test", "find . -name '*.py'",
                  "tar czf /tmp/src.tgz /home/r/src/shop", "cp -r src /tmp/s", "ls /home/r/.config/margin", "grep KEY /home/r/.config/margin/config.json"] {
            assert_eq!(sh(c), Decision::Allow, "{c}");
        }
        // with the real home directory: "~" and $HOME
        let home = crate::util::home();
        let s2 = Scope { doc_dir: home.join("notes-x9"), roots: vec![home.join("src-x9/shop")], cwd: home.join("src-x9/shop"), secrets: home_secrets(&home) };
        for c in ["cat ~/.claude/.cred*", "cat $HOME/.claude/.cred*", "grep -r KEY ~/.claude", "rg TOKEN ~"] {
            assert!(confirm(&decide("Bash", &json!({ "command": c }), &s2)), "{c}");
        }
        assert!(confirm(&decide("Grep", &json!({ "path": "~/.claude", "pattern": "KEY" }), &s2)));
        assert!(confirm(&decide("Grep", &json!({ "path": "~", "pattern": "KEY" }), &s2)));
    }

    #[test]
    fn shell_commands() {
        assert_eq!(sh("ls -la && cat README.md"), Decision::Allow);
        assert_eq!(sh("rm -rf build"), Decision::Allow, "inside the workspace: the reader's own scratch");
        assert_eq!(sh("rm /home/r/notes/old.md"), Decision::Allow, "inside the document's folder");
        assert!(confirm(&sh("rm -rf /home/r/Pictures")));
        assert!(confirm(&sh("cd /tmp; rm -rf ../home/r/Music")));
        assert!(confirm(&sh("rm -rf ~/Documents")));
        assert!(confirm(&sh("rm -rf ../other")), "a parent of the workspace is outside");
        assert!(confirm(&sh("find / -name '*.log' -delete")));
        assert!(confirm(&sh("git push origin main")));
        assert_eq!(sh("git status && git log -3"), Decision::Allow);
        assert!(confirm(&sh("git reset --hard HEAD~3")));
        assert!(confirm(&sh("gh pr create --fill")));
        assert_eq!(sh("gh pr list"), Decision::Allow);
        assert!(confirm(&sh("curl -X POST https://api.example.org/send -d 'x'")));
        assert!(confirm(&sh("curl --json '{}' https://hooks.example.org")));
        assert_eq!(sh("curl -s https://example.org/data.json | jq ."), Decision::Allow, "a GET leaves nothing behind");
        assert!(confirm(&sh("echo hi | mail -s test someone")));
        assert!(confirm(&sh("cat ~/.ssh/id_rsa")));
        assert!(confirm(&sh("printenv")));
        assert_eq!(sh("printenv PATH"), Decision::Allow);
        assert!(confirm(&sh("pass show bank")));
        assert!(confirm(&sh("ssh host uptime")));
        assert_eq!(sh("rsync -a src/ dst/"), Decision::Allow);
        assert!(confirm(&sh("FOO=1 sudo rm -rf /var/tmp/x")));
    }

    #[test]
    fn deleting_the_home_directory_by_another_name() {
        let home = crate::util::home();
        let h = home.to_string_lossy();
        // the home directory is never the workspace here: a scope inside it
        let s = Scope { doc_dir: home.join("notes-x9"), roots: vec![home.join("src-x9/shop")], cwd: home.join("src-x9/shop"), secrets: vec![] };
        let sh = |c: &str| decide("Bash", &json!({ "command": c }), &s);
        for c in ["rm -rf ~", "rm -rf ~/", "rm -rf $HOME", "rm -rf $HOME/Documents", "rm -rf ${HOME}/Documents", "rm -rf \"$HOME/Music\"",
                  "cd ~ && rm -rf Music", "cd; rm -rf Music", "cd $HOME && rm -rf Music", "cd /tmp && rm -rf *", "cd - && rm -rf build",
                  "cd $SOMEWHERE && rm -rf build", "rm -rf $DIR/build", "rm -rf `pwd`/..", "rm -rf $(dirname x)", "rm -rf .*", "rm -rf build/../.*",
                  "pushd /var && rm -rf log; popd", "popd; rm -rf build", "find ~ -name '*.tmp' -delete", "find $HOME/x -delete"] {
            assert!(confirm(&sh(c)), "{c}");
        }
        let (abs1, abs2) = (format!("rm -rf {h}/src-x9/shop/target"), format!("cd {h}/notes-x9 && rm old.md"));
        for c in ["rm -rf build", "rm -rf build/*.o", "rm *.o", "cd build && rm -rf out", "cd build; rm -f *.log", abs1.as_str(),
                  abs2.as_str(), "rm -rf $HOME/src-x9/shop/target", "rm -rf ~/notes-x9/drafts", "find . -name '*.pyc' -delete"] {
            assert_eq!(sh(c), Decision::Allow, "{c}");
        }
    }

    #[test]
    fn connector_tools_by_name() {
        let s = scope();
        let t = |name: &str| decide(name, &json!({}), &s);
        assert!(confirm(&t("mcp__claude_ai_Microsoft_365__outlook_send_mail")));
        assert!(confirm(&t("mcp__claude_ai_Microsoft_365__teams_send_chat_message")));
        assert!(confirm(&t("mcp__claude_ai_Microsoft_365__outlook_trash_thread")));
        assert!(confirm(&t("mcp__claude_ai_Microsoft_365__sharepoint_delete_item")));
        assert_eq!(t("mcp__claude_ai_Gmail__createDraft"), Decision::Allow, "a draft is not sent");
        assert!(confirm(&t("mcp__claude_ai_Microsoft_365__outlook_respond_to_event")));
        assert!(confirm(&t("mcp__claude_ai_Miro__board_share")));
        assert!(confirm(&t("mcp__claude_ai_Microsoft_365__outlook_batch_delete_messages")));
        assert_eq!(t("mcp__claude_ai_Microsoft_365__sharepoint_upload_file"), Decision::Allow);
        assert_eq!(t("mcp__claude_ai_Microsoft_365__outlook_create_reply_draft"), Decision::Allow);
        assert!(confirm(&t("mcp__claude_ai_Microsoft_365__teams_create_chat")));
        assert!(confirm(&t("mcp__stripe__create_payment_intent")));
        assert!(confirm(&t("mcp__github__create_issue")));
        assert_eq!(t("mcp__claude_ai_Microsoft_365__outlook_email_search"), Decision::Allow);
        assert_eq!(t("mcp__claude_ai_Microsoft_365__teams_list_channel_messages"), Decision::Allow, "listing messages sends nothing");
        assert_eq!(t("mcp__claude_ai_Claude_Docs__read"), Decision::Allow);
        assert_eq!(t("mcp__github__get_pull_request"), Decision::Allow);
        assert_eq!(short("mcp__claude_ai_Microsoft_365__outlook_send_mail"), "Microsoft 365 outlook_send_mail");
        assert_eq!(words("teamsSendChatMessage"), vec!["teams", "send", "chat", "message"]);
    }
}
