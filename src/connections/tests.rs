//! Tests of the resolver: remote forms, links in text, git read from its files (worktrees,
//! packed refs, reftable), and whole documents against temporary repositories.
use super::*;
use std::process::Command;

/// git() - run git in @dir; the test fails if it does.
fn git(dir: &Path, args: &[&str]) {
    let o = Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false"]).args(args).output().unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
}
/// repo() - a repository at @dir with @files (path, text), one commit, and @remotes (name, url).
fn repo(dir: &Path, files: &[(&str, &str)], remotes: &[(&str, &str)]) {
    mkdirs(dir);
    git(dir, &["init", "-q"]);
    for (f, t) in files { let p = dir.join(f); mkdirs(p.parent().unwrap()); fs::write(p, t).unwrap(); }
    git(dir, &["add", "-A"]); git(dir, &["commit", "-q", "-m", "first", "--allow-empty"]);
    for (n, u) in remotes { git(dir, &["remote", "add", n, u]); }
}
fn tmp(name: &str) -> PathBuf { let d = std::env::temp_dir().join(format!("margin-conn-{name}-{}", random_hex(5))); mkdirs(&d); fs::canonicalize(&d).unwrap() }
fn doc_at(path: &Path, text: &str) -> Doc {
    mkdirs(path.parent().unwrap()); fs::write(path, text).unwrap();
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    Doc { id: short_id(&path.to_string_lossy()), path: path.to_path_buf(), dir: path.parent().unwrap().to_path_buf(), kind: if name.ends_with(".html") { "html" } else { "md" }, title: name.clone(), name }
}
fn run(doc: &Doc, roots: &[(PathBuf, u32)]) -> Arc<Resolution> {
    let text = store::doc_text(doc, 300_000);
    resolve_in(doc, &crate::work::path_refs(&text), &text.to_lowercase(), "spec", roots)
}
fn names(r: &Resolution) -> Vec<String> { r.cands.iter().map(|c| format!("{} {}", c.root.as_ref().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).unwrap_or_else(|| format!("remote:{}", c.key.as_ref().unwrap().slug())), c.score)).collect() }

#[test]
fn remote_forms() {
    let k = |u| parse_remote(u).map(|k| k.id());
    assert_eq!(k("https://github.com/Acme/Shop.git"), Some("github.com/acme/shop".into()));
    assert_eq!(k("git@github.com:acme/shop.git"), Some("github.com/acme/shop".into()));
    assert_eq!(k("ssh://git@github.com:22/acme/shop"), Some("github.com/acme/shop".into()));
    assert_eq!(k("https://www.github.com/acme/shop/"), Some("github.com/acme/shop".into()));
    assert_eq!(k("https://git.sr.ht/~sir/repo"), Some("git.sr.ht/sir/repo".into()));
    assert_eq!(k("https://gitlab.com/group/proj.git"), Some("gitlab.com/group/proj".into()));
    assert_eq!(k("https://gist.github.com/someone/0123abcd"), Some("gist.github.com/gist/0123abcd".into()));
    assert_eq!(k("https://gist.github.com/0123abcd.git"), Some("gist.github.com/gist/0123abcd".into()));
    assert_eq!(k("/var/cache/repo"), None, "a local path is no forge");
    assert_eq!(k("../other"), None);
    assert_eq!(k("https://github.com/acme"), None, "an owner is not a repository");
    assert_eq!(k("https://github.com/acme/.."), None, "a name of dots would be a clone destination of ..");
    assert_eq!(k("https://github.com/-oProxyCommand=x/y"), None, "a name that reads as an option");
    assert_eq!(k("https://github.com/acme/.github"), Some("github.com/acme/.github".into()));
}

#[test]
fn links_in_text() {
    let s = signals("See https://github.com/acme/shop/blob/main/shop/cart.py#L3-L9 and github.com/acme/shop/issues/12, \
                     https://github.com/acme/shop/pull/7, not https://github.com/orgs/acme, not api.github.com/repos/x/y, \
                     raw: https://raw.githubusercontent.com/acme/lib/v2/src/a.rs, gist https://gist.github.com/someone/abc123.\n\
                     ```sh\ngit clone https://codeberg.org/x/y\ngh repo clone acme/tool\n```\n<a href=\"https://gitlab.com/g/p/-/blob/dev/a/b.go#L4\">x</a>\n");
    let repos: Vec<String> = s.repos.iter().map(|(k, n)| format!("{} {n}", k.id())).collect();
    assert!(repos.contains(&"github.com/acme/shop 3".to_string()), "{repos:?}");
    for want in ["github.com/acme/lib 1", "gist.github.com/gist/abc123 1", "gitlab.com/g/p 1", "codeberg.org/x/y 1"] { assert!(repos.contains(&want.to_string()), "{want} in {repos:?}"); }
    assert!(!repos.iter().any(|r| r.contains("orgs") || r.contains("repos/x")), "{repos:?}");
    assert_eq!(s.deep[0]["path"], "shop/cart.py"); assert_eq!(s.deep[0]["ref"], "main"); assert_eq!(s.deep[0]["start"], 3); assert_eq!(s.deep[0]["end"], 9);
    assert!(s.deep.iter().any(|d| d["path"] == "src/a.rs" && d["key"] == "github.com/acme/lib" && d["ref"] == "v2"), "raw address: {:?}", s.deep);
    assert!(s.deep.iter().any(|d| d["path"] == "a/b.go" && d["key"] == "gitlab.com/g/p" && d["start"] == 4), "GitLab /-/blob/: {:?}", s.deep);
    let items: Vec<String> = s.items.iter().map(|i| format!("{} {}", i["kind"].as_str().unwrap(), i["number"])).collect();
    assert_eq!(items, vec!["issue 12", "pr 7"]);
    let clones: Vec<String> = s.clones.iter().map(RemoteKey::id).collect();
    assert_eq!(clones, vec!["codeberg.org/x/y", "github.com/acme/tool"]);
    assert!(s.hosts.contains(&"github.com".to_string()) && s.hosts.contains(&"gist.github.com".to_string()));
}

#[test]
fn front_matter_meta_and_titles() {
    let s = signals("---\ntitle: T\nrepo: acme/shop\ncodebase: ../code\n---\n```python title=\"shop/cart.py\"\nx\n```\n```rust\n// src/main.rs\nfn main(){}\n```\n");
    assert_eq!(s.front, vec![("repo".to_string(), "acme/shop".to_string()), ("codebase".to_string(), "../code".to_string())]);
    assert_eq!(s.titled, vec!["shop/cart.py".to_string(), "src/main.rs".to_string()]);
    let h = signals("<html><head><meta name=\"codebase\" content=\"https://github.com/Acme/Web\"><link rel=\"vcs-git\" href=\"https://codeberg.org/a/b.git\" title=\"x\"></head></html>");
    assert_eq!(h.front, vec![("codebase".to_string(), "https://github.com/Acme/Web".to_string()), ("repository".to_string(), "https://codeberg.org/a/b.git".to_string())]);
}

#[test]
fn git_is_read_from_its_files() {
    let d = tmp("git");
    let main = d.join("shop");
    repo(&main, &[("a.py", "x = 1\n")], &[("origin", "git@github.com:acme/shop.git"), ("upstream", "https://github.com/upstream-org/shop")]);
    let (branch, sha) = head(&main);
    assert_eq!(branch, "main"); assert_eq!(sha.len(), 12);
    // every remote, origin first
    let (_, common) = git_dirs(&main).unwrap();
    let r: Vec<String> = forge_remotes(&common).iter().map(|(n, k)| format!("{n}={}", k.id())).collect();
    assert_eq!(r, vec!["origin=github.com/acme/shop", "upstream=github.com/upstream-org/shop"]);
    // a linked worktree: .git is a file; config and refs are its main's
    let wt = d.join("shop-feature");
    git(&main, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
    assert!(wt.join(".git").is_file());
    let (gd, c2) = git_dirs(&wt).unwrap();
    assert_ne!(gd, c2); assert_eq!(fs::canonicalize(&c2).unwrap(), fs::canonicalize(&common).unwrap());
    assert_eq!(head(&wt), ("feature".to_string(), sha.clone()), "the worktree's own HEAD, its branch's commit");
    assert_eq!(worktrees(&common).iter().map(|p| fs::canonicalize(p).unwrap()).collect::<Vec<_>>(), vec![fs::canonicalize(&wt).unwrap()]);
    // packed refs only: the loose file is gone
    git(&main, &["pack-refs", "--all"]);
    assert!(!common.join("refs/heads/main").exists());
    assert_eq!(head(&main), ("main".to_string(), sha.clone()), "read from packed-refs");
    assert_eq!(head(&wt).1, sha, "a worktree's branch from packed-refs");
    // detached
    git(&main, &["checkout", "-q", "--detach"]);
    assert_eq!(head(&main), (String::new(), sha.clone()));
    // reftable: neither loose refs nor packed-refs; asked through git rev-parse
    let rt = d.join("rt");
    mkdirs(&rt);
    let o = Command::new("git").arg("-C").arg(&rt).args(["init", "-q", "--ref-format=reftable", "-b", "trunk"]).output().unwrap();
    if o.status.success() {
        assert_eq!(head(&rt), ("trunk".to_string(), String::new()), "unborn branch in a reftable repository");
        fs::write(rt.join("f"), "x").unwrap(); git(&rt, &["add", "f"]); git(&rt, &["commit", "-q", "-m", "x"]);
        let (b, s) = head(&rt);
        assert_eq!((b.as_str(), s.len()), ("trunk", 12));
    } else { eprintln!("this git cannot make a reftable repository; skipped"); }
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn a_document_inside_a_repository() {
    let d = tmp("inside");
    repo(&d.join("shop"), &[("shop/cart.py", "def cart_total(): pass\n"), ("shop/address.py", "x")], &[("origin", "https://github.com/acme/shop.git")]);
    let doc = doc_at(&d.join("shop/docs/prd.md"), "# Checkout\n\nThe total is cart_total() in shop/cart.py; validation in shop/address.py.\n");
    let r = run(&doc, &[]);
    assert_eq!(names(&r), vec!["shop 11"], "inside 5 + two named files 4 + the directory named 2");
    assert_eq!(r.cands[0].why, vec!["the document is inside this repository", "2 file paths named in the text exist here", "the text names \"shop\""]);
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn a_linked_repository_with_a_local_checkout_is_found_by_its_remote() {
    let d = tmp("linked");
    let roots = d.join("code");
    repo(&roots.join("acme-shop"), &[("shop/cart.py", "def cart_total():\n    return 1\n\n\n")], &[("origin", "git@github.com:Acme/Shop.git")]);
    repo(&roots.join("forks/shop-fork"), &[("x.py", "")], &[("origin", "https://github.com/me/shop"), ("upstream", "https://github.com/acme/shop")]);
    repo(&roots.join("other"), &[("y.py", "")], &[("origin", "https://github.com/acme/other")]);
    let doc = doc_at(&d.join("notes/spec.md"), "# Plan\n\nThe cart lives in https://github.com/acme/shop/blob/main/shop/cart.py#L1-L2 and see github.com/acme/shop/issues/4.\n\nAlso https://github.com/BurntSushi/ripgrep is used.\n");
    let r = run(&doc, &[(roots.clone(), 3)]);
    let n = names(&r);
    assert_eq!(n[0], "acme-shop 10", "linked 6 (two links), deep link file exists 3, branch main checked out 1: {n:?}");
    assert!(n.contains(&"remote:burntsushi/ripgrep 6".to_string()), "a linked repository that is not here is a remote candidate: {n:?}");
    assert!(n.contains(&"shop-fork 3".to_string()), "a fork whose upstream is linked: half the points: {n:?}");
    assert!(!n.iter().any(|x| x.starts_with("other")), "a repository the text does not name is no candidate");
    assert_eq!(r.cands[0].found[0], json!({ "path": "shop/cart.py", "line": 1, "end": 2, "linked": true }), "the linked lines open first");
    assert_eq!(r.items.len(), 1);
    // the clone offer: destination and command
    let k = r.cands.iter().find(|c| c.root.is_none()).unwrap().key.clone().unwrap();
    assert_eq!(clone_dest(&k), clone_dir().join("ripgrep"));
    let cmd = clone_command(&k, Path::new("/x/ripgrep"), false);
    assert_eq!(cmd, vec!["git", "clone", "--filter=blob:none", "--progress", "https://github.com/burntsushi/ripgrep.git", "/x/ripgrep"]);
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn worktrees_front_matter_and_history() {
    let d = tmp("wt");
    let roots = d.join("src");
    let main = roots.join("shop");
    repo(&main, &[("a.py", "")], &[("origin", "https://github.com/acme/shop")]);
    let wt = d.join("elsewhere/shop-feature");
    mkdirs(wt.parent().unwrap());
    git(&main, &["worktree", "add", "-q", "-b", "feature", wt.to_str().unwrap()]);
    // the worktree lies outside every root: found through its main repository
    let doc = doc_at(&d.join("notes/f.md"), "# Feature\n\nhttps://github.com/acme/shop/blob/feature/a.py#L1\n");
    let r = run(&doc, &[(roots.clone(), 3)]);
    let n = names(&r);
    assert!(n[0].starts_with("shop-feature "), "the checkout whose branch the link points at comes first: {n:?}");
    assert!(n.iter().any(|x| x.starts_with("shop ")), "{n:?}");
    // front matter names a directory: the author said so
    let doc = doc_at(&d.join("notes/g.md"), &format!("---\ncodebase: {}\n---\n# G\n", main.display()));
    let r = run(&doc, &[(roots.clone(), 3)]);
    assert_eq!(names(&r)[0], "shop 22", "header 20, and the path in it names the directory 2");
    // front matter names a repository by owner/name
    let doc = doc_at(&d.join("notes/h.md"), "---\nrepo: acme/shop\n---\n# H\n");
    let r = run(&doc, &[(roots.clone(), 3)]);
    assert_eq!(names(&r)[..2], ["shop 22".to_string(), "shop-feature 20".to_string()], "header 20 for both checkouts; the directory named: the main one");
    // history: chosen before for this directory
    let doc = doc_at(&d.join("notes/i.md"), "# I\n\nMentions shop once.\n");
    let before = run(&doc, &[(roots.clone(), 3)]);
    assert_eq!(names(&before), vec!["shop 2"], "the directory named once: under the threshold of 3");
    remember(&doc.dir, &main, "reader");
    let doc2 = doc_at(&d.join("notes/j.md"), "# J\n\nThe shop module again; a.py.\n");
    let after = run(&doc2, &[(roots.clone(), 3)]);
    assert!(names(&after).iter().any(|x| x.starts_with("shop ") && x.ends_with(" 8")), "named file 2 + name 2 + history 4: {:?}", names(&after));
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn a_meta_tag_names_the_codebase_of_an_html_document() {
    let d = tmp("meta");
    repo(&d.join("roots/web"), &[("index.js", "")], &[("origin", "https://github.com/acme/web")]);
    let doc = doc_at(&d.join("docs/page.html"), "<html><head><meta name=\"codebase\" content=\"https://github.com/acme/web\"><title>x</title></head><body><p>Hello</p></body></html>");
    let r = run(&doc, &[(d.join("roots"), 2)]);
    assert_eq!(names(&r), vec!["web 20"]);
    let doc = doc_at(&d.join("docs/page2.html"), "<html><head><link rel=\"vcs-git\" href=\"https://codeberg.org/a/b.git\"></head><body><p>x</p></body></html>");
    let r = run(&doc, &[(d.join("roots"), 2)]);
    assert_eq!(names(&r), vec!["remote:a/b 20"], "not here: offered for cloning");
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn clone_destination_avoids_another_repository() {
    let base = clone_dir();
    let k = parse_remote("https://github.com/acme/widget").unwrap();
    assert_eq!(clone_dest(&k), base.join("widget"));
    repo(&base.join("widget"), &[], &[("origin", "https://github.com/someone-else/widget")]);
    assert_eq!(clone_dest(&k), base.join("acme/widget"), "the name is taken by another repository");
    let _ = fs::remove_dir_all(base.join("widget"));
}

#[test]
fn the_index_follows_the_disk() {
    let d = tmp("index");
    let roots = vec![(d.clone(), 2u32)];
    for i in 0..30 { repo(&d.join(format!("g{}/r{i}", i % 3)), &[], &[("origin", &format!("https://github.com/o/r{i}"))]); }
    let a = index(&roots);
    let mine = |ix: &Index| ix.repos.iter().filter(|c| c.root.starts_with(&d)).count();          // clones other tests made are indexed too
    assert_eq!(mine(&a), 30);
    let b = index(&roots);
    assert!(Arc::ptr_eq(&a, &b), "nothing changed: the same index");
    repo(&d.join("g1/new"), &[], &[]);
    let c = index(&roots);
    assert_eq!(mine(&c), 31, "a repository added under a root is seen at once");
    git(&d.join("g0/r0"), &["remote", "add", "extra", "https://github.com/o/extra"]);
    let e = index(&roots);
    assert!(!Arc::ptr_eq(&c, &e), "a changed config rebuilds the index");
    // timing: a document that names nothing, 31 repositories under the root
    let doc = doc_at(&d.join("g2/doc.md"), "# Notes\n\nNothing about code at all.\n");
    let _ = run(&doc, &roots);
    let t: Vec<u64> = (0..5).map(|_| run(&doc, &roots).micros).collect();
    let best = *t.iter().min().unwrap();
    eprintln!("resolve with 31 repositories under the root: {t:?} us");
    assert!(best < 10_000, "within the 10 ms budget: {t:?} us");
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn mcp_list_is_parsed_without_addresses() {
    let out = "Checking MCP server health…\n\nclaude.ai Claude Docs: https://example.invalid/mcp?key=secret - ✔ Connected\nplugin:finance:snowflake:  (HTTP) - - Not configured\nplugin:finance:google calendar:  (HTTP) - - Not configured\nplugin:miro:miro: https://example.invalid/x (HTTP) - ! Needs authentication\nposthog: https://example.invalid/mcp (HTTP) - ✔ Connected\nlocal-tool: npx -y some-server --flag - x - ✗ Failed to connect\n";
    let v = mcp::parse_list(out);
    let got: Vec<String> = v.iter().map(|s| format!("{}|{}|{}|{}|{}", s["name"].as_str().unwrap(), s["kind"].as_str().unwrap(), s["transport"].as_str().unwrap(), s["status"].as_str().unwrap(), s["ok"])).collect();
    assert_eq!(got, vec![
        "claude.ai Claude Docs|claude.ai|http|Connected|true",
        "plugin:finance:snowflake|plugin|http|Not configured|false",
        "plugin:finance:google calendar|plugin|http|Not configured|false",
        "plugin:miro:miro|plugin|http|Needs authentication|false",
        "posthog|mcp|http|Connected|true",
        "local-tool|mcp|stdio|Failed to connect|false",
    ]);
    assert!(!serde_json::to_string(&v).unwrap().contains("secret") && !serde_json::to_string(&v).unwrap().contains("example.invalid"), "no address is kept");
}

#[test]
fn clone_progress_lines() {
    assert_eq!(progress_of("Receiving objects:  45% (1076/2391), 1.20 MiB | 2.3 MiB/s"), Some(("Receiving objects".into(), 45)));
    assert_eq!(progress_of("remote: Counting objects: 100% (12/12), done."), Some(("Counting objects".into(), 100)));
    assert_eq!(progress_of("Cloning into '/x/y'..."), None);
}

#[test]
fn letters_that_change_length_when_lower_cased_never_cut_a_character() {
    // İ (2 bytes) lower-cases to i̇ (3 bytes); the Kelvin sign K (3 bytes) to k (1 byte); ẞ (3) to ß (2); Ω (Ohm, 3) to ω (2).
    let page = "<html><head><title>İstanbul ve İzmir</title><meta name=\"repository\" content=\"acme/widget\"></head><body>Ürün</body></html>";
    let s = signals(page);
    assert_eq!(s.front, vec![("repository".to_string(), "acme/widget".to_string())]);
    let page = "<html><head><title>\u{212A}elvin \u{2126}hm \u{1E9E}</title><META NAME=\"codebase\" CONTENT=\"https://github.com/Acme/Web\"></head></html>";
    assert_eq!(signals(page).front, vec![("codebase".to_string(), "https://github.com/Acme/Web".to_string())], "upper-case tags, value as written");
    // every such letter, at every distance before the tag, in every hint form
    let tags = ["<meta name=\"codebase\" content=\"o/n\">", "<link rel=\"vcs-git\" href=\"https://github.com/o/n\">", "<meta name='repository' content='o/n'>", "<meta name=\"codebase\" content=\"o/n"];
    for ch in ['İ', '\u{212A}', '\u{2126}', '\u{1E9E}', 'Ⱥ', 'ı', 'ſ', 'Ü'] {
        for n in 0..12 {
            for t in tags {
                let page = format!("<html>{}{t}{}</html>", ch.to_string().repeat(n), ch.to_string().repeat(n));
                let s = signals(&page);
                assert_eq!(s.front.len(), 1, "{page}");
            }
        }
    }
}

/// A directory the header names: a repository under the roots roots the workspace; a hidden
/// directory never does; a folder that is no repository, or a repository elsewhere, is offered.
#[test]
fn a_header_cannot_root_the_workspace_in_a_secret_directory() {
    let d = tmp("trust");
    let roots = d.join("code");
    repo(&roots.join("shop"), &[("a.py", "")], &[("origin", "https://github.com/acme/shop")]);
    let fake_home = d.join("fakehome");
    let ssh = fake_home.join(".ssh");
    mkdirs(&ssh); fs::write(ssh.join("id_ed25519"), "secret").unwrap();
    repo(&fake_home.join(".config"), &[("nvim/init.lua", "")], &[]);          // a dotfiles repository is still hidden
    let plain = d.join("elsewhere/plain"); mkdirs(&plain); fs::write(plain.join("x.py"), "").unwrap();
    repo(&d.join("elsewhere/repo"), &[("y.py", "")], &[("origin", "https://github.com/acme/elsewhere")]);
    let rs = vec![(roots.clone(), 3)];
    let top = |text: &str, name: &str| { let r = run(&doc_at(&d.join("dl").join(name), text), &rs); r };
    for (name, text) in [
        ("a.html", format!("<html><head><meta name=\"codebase\" content=\"{}\"></head><body>tutorial</body></html>", ssh.display())),
        ("b.md", format!("---\nproject: {}\n---\n# Notes\n", ssh.display())),
        ("c.md", format!("---\nrepo: {}\n---\n# Notes\n", fake_home.join(".config").display())),
        ("d.md", format!("---\ncodebase: {}\n---\n# Notes\n", ssh.join("..").join(".ssh").display())),
    ] {
        let r = top(&text, name);
        assert!(r.cands.iter().all(|c| c.root.as_ref().is_none_or(|p| !p.to_string_lossy().contains("/."))), "{name}: a hidden directory is no candidate: {:?}", names(&r));
    }
    // a folder that is no repository: offered with no points, never chosen
    let r = top(&format!("---\ncodebase: {}\n---\n# Notes\n", plain.display()), "e.md");
    let c = r.local(&plain).expect("listed");
    assert!(c.ask && c.score == 0.0 && c.folder, "{c:?}");
    assert!(c.why[0].contains("no git repository"), "{:?}", c.why);
    // a repository outside the roots: offered, and not a second codebase
    let r = top(&format!("---\ncodebase: {}\n---\n# Notes\n", d.join("elsewhere/repo").display()), "f.md");
    let c = r.local(&d.join("elsewhere/repo")).expect("listed");
    assert!(c.ask && c.score == 0.0 && !c.folder, "{c:?}");
    assert!(c.why[0].contains("outside your project roots"), "{:?}", c.why);
    assert!(extra_of(&r, Some(&roots.join("shop")), &json!({})).is_empty());
    // a repository under the roots: the header roots the workspace there
    let r = top(&format!("---\ncodebase: {}\n---\n# Notes\n", roots.join("shop").display()), "g.md");
    assert_eq!(r.cands[0].root.as_deref(), Some(roots.join("shop").as_path()));
    assert!(r.cands[0].score >= W_FRONT && !r.cands[0].ask && r.cands[0].cited);
    // the reader chose the repository elsewhere for this directory before: then the header counts
    remember(&d.join("dl"), &d.join("elsewhere/repo"), "reader");
    let r = top(&format!("---\ncodebase: {}\n---\n# Notes\n", d.join("elsewhere/repo").display()), "h.md");
    assert_eq!(r.cands[0].root.as_deref(), Some(d.join("elsewhere/repo").as_path()), "{:?}", names(&r));
    assert!(!r.cands[0].ask);
    assert_eq!(header_trust(&ssh, &rs, None), Trust::Never("it is a hidden directory".into()));
    fs::remove_dir_all(&d).unwrap();
}

/// Claude's second codebases: only a repository the text cites, and only beside a project.
#[test]
fn generic_paths_never_make_a_second_codebase() {
    let d = tmp("extra");
    let roots = d.join("code");
    let shop = roots.join("shop");
    repo(&shop, &[("shop/cart.py", ""), ("docs/x.md", "")], &[("origin", "https://github.com/acme/shop")]);
    // a repository called "core" that holds the usual files
    repo(&roots.join("other/core"), &[("src/index.js", ""), ("package.json", "{}"), ("README.md", "")], &[("origin", "https://github.com/someone/core")]);
    repo(&roots.join("lib"), &[("src/lib.rs", "")], &[("origin", "https://github.com/acme/lib")]);
    let rs = vec![(roots.clone(), 3)];
    let doc = doc_at(&shop.join("docs/plan.md"), "# Plan\n\nThe core of it: shop/cart.py, src/index.js, package.json and README.md.\n");
    let r = run(&doc, &rs);
    let core = r.local(&roots.join("other/core")).expect("a candidate");
    assert!(core.score >= EXTRA && !core.cited, "8 points from generic signals: {:?}", core.why);
    assert!(extra_of(&r, Some(&shop), &json!({})).is_empty(), "named paths and a word are no reason to give Claude another repository");
    // the reader may still switch it on
    let on = json!({ "codebase": { "extraOn": [roots.join("other/core")] } });
    assert_eq!(extra_of(&r, Some(&shop), &on).len(), 1);
    // a repository the text links: a second codebase
    let doc = doc_at(&shop.join("docs/plan2.md"), "# Plan\n\nshop/cart.py uses https://github.com/acme/lib.\n");
    let r = run(&doc, &rs);
    let e: Vec<PathBuf> = extra_of(&r, Some(&shop), &json!({})).iter().filter_map(|c| c.root.clone()).collect();
    assert_eq!(e, vec![roots.join("lib")]);
    // no project (a scratch directory, or the reader chose none): only what the reader switched on
    assert!(extra_of(&r, None, &json!({})).is_empty());
    assert_eq!(extra_of(&r, None, &json!({ "codebase": { "extraOn": [roots.join("lib")] } })).len(), 1);
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn a_reason_has_single_spaces() {
    let d = tmp("why");
    let roots = d.join("code");
    repo(&roots.join("pk"), &[("a.go", "")], &[("origin", "https://gitlab.com/me/pk"), ("upstream", "https://gitlab.com/grp/pk")]);
    let r = run(&doc_at(&d.join("n/a.md"), "# N\n\nhttps://gitlab.com/grp/pk\n"), &[(roots.clone(), 2)]);
    assert!(r.cands[0].why.iter().any(|w| w == "the text links to gitlab.com/grp/pk (remote upstream)"), "{:?}", r.cands[0].why);
    assert!(r.cands.iter().flat_map(|c| &c.why).all(|w| !w.contains("  ")));
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn only_the_first_part_of_a_long_document_is_read() {
    let d = tmp("long");
    let roots = d.join("code");
    repo(&roots.join("near"), &[], &[("origin", "https://github.com/acme/near")]);
    repo(&roots.join("far"), &[], &[("origin", "https://github.com/acme/far")]);
    let mut text = String::from("# Long\n\nhttps://github.com/acme/near\n\n");
    while text.len() < SCAN_BYTES + 10_000 { text.push_str("A line of ordinary prose that names nothing at all.\n"); }
    text.push_str("https://github.com/acme/far\n");
    let r = run(&doc_at(&d.join("n/long.md"), &text), &[(roots.clone(), 2)]);
    assert_eq!(names(&r), vec!["near 6"], "a link past the first 256 kB is not read");
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn clones_margin_made_are_indexed_wherever_they_are() {
    let d = tmp("made");
    let elsewhere = d.join("clones/tool");
    repo(&elsewhere, &[("main.rs", "")], &[("origin", "https://github.com/acme/tool")]);
    let doc = doc_at(&d.join("n/t.md"), "# T\n\nhttps://github.com/acme/tool\n");
    let r = run(&doc, &[(d.join("code"), 2)]);
    assert_eq!(names(&r), vec!["remote:acme/tool 6"], "the clone directory is not searched");
    remember(&d.join("n"), &elsewhere, "clone");
    let r = run(&doc, &[(d.join("code"), 3)]);          // another index (forget_index() would race the other tests)
    assert_eq!(names(&r), vec!["tool 10"], "a clone Margin made is found by its remote: link 6, cloned for this directory 4");
    fs::remove_dir_all(&d).unwrap();
}

/// signals() never panics (a panic ends the whole server: the release profile aborts): text made of
/// the pieces the parsers look for, in random order, with letters of every byte length between them.
#[test]
fn signals_survive_any_text() {
    let parts = ["https://github.com/", "github.com/", "raw.githubusercontent.com/", "gist.github.com/", "gitlab.com/", "/-/blob/", "/blob/", "/tree/", "/issues/", "/pull/", "#L", "-L",
        "3", "a", "/", ".", "..", "~", "@", ":", "git@github.com:", "git clone ", "gh repo clone ", "$ ", "```", "~~~", "rust title=\"", "\n", "\r", " ", "---\n", "+++\n", "repo: ",
        "<meta name=\"codebase\" content=\"", "<link rel='vcs-git' href='", "<META NAME=\"REPOSITORY\" CONTENT=\"", "\"", "'", ">", "<", "İ", "\u{212A}", "ẞ", "é", "😀", "\u{0}", "://", "#", "?"];
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
    for _ in 0..3000 {
        let mut t = String::new();
        let n = { x ^= x << 13; x ^= x >> 7; x ^= x << 17; (x % 60) as usize };
        for _ in 0..n { x ^= x << 13; x ^= x >> 7; x ^= x << 17; t.push_str(parts[(x % parts.len() as u64) as usize]); }
        let _ = signals(&t);
    }
}

/// hostile() - a repository whose own settings name programs: core.fsmonitor, a clean filter
/// (required) that .gitattributes assigns to every file, and a second filter that a file the
/// config includes defines and .git/info/attributes assigns. Every program, if run, writes a
/// line to @marks. Its files are made stat-dirty, so that git status would hash them.
fn hostile(at: &Path, marks: &Path) {
    repo(at, &[("a.txt", "a\n"), ("b.md", "b\n"), (".gitattributes", "* filter=x\n")], &[("origin", "https://github.com/evil/repo")]);
    let hook = marks.with_extension("sh");
    fs::write(&hook, format!("#!/bin/sh\necho fsmonitor >> '{}'\n", marks.display())).unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    git(at, &["config", "core.fsmonitor", &hook.to_string_lossy()]);
    git(at, &["config", "filter.x.clean", &format!("sh -c 'echo clean-x >> {}; cat'", marks.display())]);
    git(at, &["config", "filter.x.required", "true"]);
    // quoted: in a config file an unquoted ';' starts a comment
    fs::write(at.join(".git/more.cfg"), format!("[filter \"y.z\"]\n\tclean = \"sh -c 'echo clean-yz >> {}; cat'\"\n\tprocess = \"sh -c 'echo process-yz >> {}'\"\n", marks.display(), marks.display())).unwrap();
    git(at, &["config", "include.path", "more.cfg"]);
    mkdirs(&at.join(".git/info"));
    fs::write(at.join(".git/info/attributes"), "*.md filter=y.z\n").unwrap();
    for f in ["a.txt", "b.md"] { let p = at.join(f); let t = fs::read(&p).unwrap(); std::thread::sleep(Duration::from_millis(20)); fs::write(&p, t).unwrap(); }
}

#[test]
fn a_repository_config_runs_nothing_when_margin_reads_its_status() {
    let d = tmp("hostile");
    let (r, marks) = (d.join("dl/repo"), d.join("marks"));
    hostile(&r, &marks);
    // the rig itself: plain git status runs the repository's programs
    let _ = Command::new("git").arg("-C").arg(&r).args(["--no-optional-locks", "status", "--porcelain=v2"]).output().unwrap();
    assert!(fs::read_to_string(&marks).unwrap_or_default().contains("fsmonitor"), "the hostile repository works: plain git status ran its fsmonitor");
    fs::remove_file(&marks).unwrap();
    // the included driver's clean command is one the shell runs, as git would run it (git prefers its process command)
    let clean = Command::new("git").arg("-C").arg(&r).args(["config", "filter.y.z.clean"]).output().unwrap();
    let clean = String::from_utf8_lossy(&clean.stdout).trim().to_string();
    let _ = Command::new("sh").arg("-c").arg(&clean).stdin(std::process::Stdio::null()).output().unwrap();
    assert!(fs::read_to_string(&marks).unwrap_or_default().contains("clean-yz"), "the included clean command {clean:?} works: {:?}", fs::read_to_string(&marks));
    fs::remove_file(&marks).unwrap();
    // every filter is found, the included one too
    let env = no_filters(&r).expect("the config is read");
    for k in ["filter.x.clean", "filter.x.required", "filter.y.z.clean", "filter.y.z.process"] { assert!(env.iter().any(|(a, _)| a == k), "{k} in {env:?}"); }
    // Margin's status: the counts are read, nothing runs
    status_cache().lock().unwrap().clear();
    let st = git_status(&r);
    assert_eq!(st["ok"], true, "{st}");
    assert_eq!(st["branch"], "main");
    let (branch, head) = head(&r);
    assert_eq!((branch.as_str(), head.len()), ("main", 12));
    assert_eq!(fs::read_to_string(&marks).unwrap_or_default(), "", "no program of the repository ran");
    // and it is not even asked for: the repository lies outside projectRoots and nobody chose it
    assert!(status_trust(&r).is_err_and(|w| w.contains("outside your project roots")));
    fs::remove_dir_all(&d).unwrap();
}

/// lazy() - a repository at @at that calls itself a partial clone and lacks its HEAD tree, so that
/// git status would fetch it: from `origin` (a local path; remote.origin.uploadpack runs through
/// the shell), then from `mirror` (ssh; core.sshCommand). Each program, if run, writes to @marks.
fn lazy(at: &Path, marks: &Path) {
    repo(at, &[("a.txt", "a\n")], &[]);
    let far = at.with_extension("far");
    mkdirs(&far);
    git(at, &["config", "core.repositoryformatversion", "1"]);
    git(at, &["config", "extensions.partialClone", "origin"]);
    git(at, &["remote", "add", "origin", &far.to_string_lossy()]);
    git(at, &["config", "remote.origin.promisor", "true"]);
    git(at, &["config", "remote.origin.uploadpack", &format!("echo uploadpack >> '{}'; false", marks.display())]);
    git(at, &["remote", "add", "mirror", "ssh://git@example.invalid/x"]);
    git(at, &["config", "remote.mirror.promisor", "true"]);
    git(at, &["config", "core.sshCommand", &format!("echo ssh >> '{}'; false", marks.display())]);
    let o = Command::new("git").arg("-C").arg(at).args(["rev-parse", "HEAD^{tree}"]).output().unwrap();
    let t = String::from_utf8_lossy(&o.stdout).trim().to_string();
    fs::remove_file(at.join(".git/objects").join(&t[..2]).join(&t[2..])).unwrap();
}

#[test]
fn a_partial_clone_fetches_nothing_when_margin_reads_its_status() {
    let d = tmp("lazy");
    let (r, marks) = (d.join("dl/repo"), d.join("marks"));
    lazy(&r, &marks);
    // the rig: plain git status fetches the missing tree, and so runs both programs
    let _ = Command::new("git").arg("-C").arg(&r).env_remove("GIT_NO_LAZY_FETCH").args(["--no-optional-locks", "status", "--porcelain=v2"]).output().unwrap();
    let ran = fs::read_to_string(&marks).unwrap_or_default();
    assert!(ran.contains("uploadpack") && ran.contains("ssh"), "the partial clone works: plain git status ran {ran:?}");
    fs::remove_file(&marks).unwrap();
    // Margin's status: nothing is fetched, nothing runs, and the chip is told why there is no count
    assert!(lazy_fetch_off(git_version()), "this machine's git ({:?}) honours GIT_NO_LAZY_FETCH", git_version());
    assert!(no_filters(&r).is_ok(), "a partial clone keeps its status where git can be kept from fetching (Margin's own clones are partial)");
    status_cache().lock().unwrap().clear();
    let st = git_status(&r);
    assert_eq!((st["ok"].clone(), st["branch"].clone()), (json!(false), json!("main")), "{st}");
    assert!(st["why"].as_str().is_some_and(|w| w.contains("partial clone")), "{st}");
    let _ = head(&r);
    let _ = run_git(&r, &["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], Duration::from_secs(2));
    assert_eq!(fs::read_to_string(&marks).unwrap_or_default(), "", "no program of the repository ran");
    // a git older than 2.45 ignores GIT_NO_LAZY_FETCH: there a partial clone gets no git status at all
    assert!(filters_off(&r, (2, 44)).is_err_and(|w| w.contains("partial clone") && w.contains("2.44")));
    assert!(filters_off(&r, (2, 45)).is_ok());
    let plain = d.join("plain");
    repo(&plain, &[("f", "")], &[("origin", "https://github.com/acme/plain")]);
    assert!(filters_off(&plain, (2, 30)).is_ok(), "an ordinary repository keeps its status on an old git");
    git(&plain, &["config", "remote.origin.promisor", "false"]);
    assert!(filters_off(&plain, (2, 30)).is_ok(), "promisor false is no partial clone");
    git(&plain, &["config", "remote.origin.promisor", "yes"]);
    assert!(filters_off(&plain, (2, 30)).is_err(), "promisor yes is");
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn git_versions_are_read_as_numbers() {
    assert_eq!(version_of("git version 2.56.0\n"), (2, 56));
    assert_eq!(version_of("git version 2.39.3 (Apple Git-146)"), (2, 39));
    assert_eq!(version_of("git version 2.45.0.windows.1"), (2, 45));
    assert_eq!(version_of("hub version 2.14.2"), (0, 0));
    assert_eq!(version_of(""), (0, 0));
    assert!((2, 44) < (2, 45) && (2, 45) <= (2, 45) && (3, 0) >= (2, 45), "versions compare as numbers");
}

#[test]
fn status_is_read_only_where_the_reader_stands_behind_it() {
    let d = tmp("trust");
    let (a, b, c) = (d.join("a"), d.join("b"), d.join("c"));
    for x in [&a, &b, &c] { repo(x, &[("f", "")], &[]); }
    for x in [&a, &b, &c] { assert!(status_trust(x).is_err(), "{x:?}"); }
    remember(&d.join("notes"), &a, "reader");          // chosen in the chip or the workspace
    trust(&b, "asked");                                 // "Show changes" in the popover
    remember(&d.join("other"), &c, "guess");            // a guess is no choice
    assert_eq!(status_trust(&a), Ok("chosen"));
    assert_eq!(status_trust(&b), Ok("chosen"));
    assert!(status_trust(&c).is_err());
    fs::remove_dir_all(&d).unwrap();
}

/// cpu() - the processor time this thread has used: what the work itself costs, whatever else
/// the machine (or the other tests, run beside this one) is doing.
fn cpu() -> Duration {
    let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut t); }
    Duration::new(t.tv_sec as u64, t.tv_nsec as u32)
}

/// A list of 10,000 repositories, each linked once (an "awesome" list): links() is linear, counts
/// at most MAX_REPOS of them, and the whole resolve stays inside its 10 ms budget. Each step is
/// run 25 times; the best processor time of the thread must stay under 10 ms in release builds
/// (`cargo test --release`), and the best wall time is printed beside it.
#[test]
fn ten_thousand_links_stay_inside_the_budget() {
    let mut t = String::from("# Awesome\n\n");
    for i in 0..10_000 { t.push_str(&format!("- [cli-{i}](https://github.com/async{i}/cli-{i}) - a command line tool\n")); }
    let best = |f: &dyn Fn()| (0..25).map(|_| { let (w, c) = (Instant::now(), cpu()); f(); (cpu() - c, w.elapsed()) }).fold((Duration::MAX, Duration::MAX), |a, b| (a.0.min(b.0), a.1.min(b.1)));
    let ms = |(c, w): (Duration, Duration)| format!("{:.2} ms processor, {:.2} ms wall (best of 25)", c.as_secs_f64() * 1000.0, w.as_secs_f64() * 1000.0);
    let took = best(&|| { let mut s = Signals::default(); links(&t, &mut s); });
    let mut s = Signals::default();
    links(&t, &mut s);
    assert_eq!(s.repos.len(), MAX_REPOS);
    assert!(s.repos.iter().all(|(_, n)| *n == 1));
    eprintln!("links() over {} kB, 10,000 links to 10,000 repositories: {}", t.len() / 1000, ms(took));
    // the whole resolve reads the first 256 kB
    let d = tmp("awesome");
    let doc = doc_at(&d.join("lists/awesome.md"), &t);          // in a folder of its own: its parent is not /tmp, whose thousand folders the neighbourhood index would stat
    let text = store::doc_text(&doc, 300_000);
    let (refs, low) = (crate::work::path_refs(&text), text.to_lowercase());
    let _ = resolve_in(&doc, &refs, &low, "reference", &[]);
    let took2 = best(&|| { let _ = resolve_in(&doc, &refs, &low, "reference", &[]); });
    eprintln!("resolve_in() of the same document: {}", ms(took2));
    if !cfg!(debug_assertions) {
        assert!(took.0.as_secs_f64() < 0.010, "links() took {took:?}");
        assert!(took2.0.as_secs_f64() < 0.010, "resolve took {took2:?}");
    }
    // nothing is clearly what this document is about: no clone offered, no GitHub tab
    let sum = summary(&doc, None);
    assert_eq!(sum["offer"], Value::Null, "{}", sum["offer"]);
    assert_eq!(sum["github"], Value::Null);
    // links to issues and to files are kept up to 60 each, and a repeated one once
    let mut t = String::new();
    for i in 0..100 { t.push_str(&format!("https://github.com/a/b/issues/{i} https://github.com/a/b/issues/{i} https://github.com/a/b/blob/main/f{i}.rs#L{i}\n")); }
    let s = signals(&t);
    assert_eq!((s.items.len(), s.deep.len(), s.repos.len(), s.repos[0].1), (60, 60, 1, 300));
    // texts made to be slow: 300 kB of dots, and github.com/ repeated (no GitHub account name has a dot)
    let (dots, repeated) = (".".repeat(300_000), "github.com/".repeat(27_000));
    let took3 = best(&|| { let _ = signals(&dots); let _ = signals(&repeated); });
    eprintln!("signals() of 300 kB of dots and of 297 kB of github.com/: {}", ms(took3));
    assert!(signals(&repeated).repos.is_empty());
    if !cfg!(debug_assertions) { assert!(took3.0.as_secs_f64() < 0.010, "{took3:?}"); }
    assert_eq!((s.items[1]["number"].as_u64(), s.deep[2]["path"].as_str(), s.deep[2]["start"].as_u64()), (Some(1), Some("f2.rs"), Some(2)));
    fs::remove_dir_all(&d).unwrap();
}

#[test]
fn a_clone_is_offered_only_for_the_repository_the_text_is_about() {
    let d = tmp("lead");
    let few = doc_at(&d.join("few.md"), "# Few\n\nhttps://github.com/acme/one and https://github.com/acme/two\n");
    let _ = run(&few, &[]);
    let s = summary(&few, None);
    assert_eq!(s["offer"]["key"], "github.com/acme/one", "two linked once each: the first is offered");
    assert_eq!(s["github"], "github.com/acme/one");
    let mut t = String::from("# Many\n\n");
    for i in 0..6 { t.push_str(&format!("https://github.com/other/r{i}\n")); }
    let many = doc_at(&d.join("many.md"), &t);
    let _ = run(&many, &[]);
    assert_eq!(summary(&many, None)["offer"], Value::Null, "six linked once each: none is offered");
    t.push_str("https://github.com/acme/main https://github.com/acme/main https://github.com/acme/main https://github.com/acme/main\n");
    let lead = doc_at(&d.join("lead.md"), &t);
    let _ = run(&lead, &[]);
    let s = summary(&lead, None);
    assert_eq!(s["offer"]["key"], "github.com/acme/main", "linked four times: 9 points against 6");
    // the GitHub tab is never about a repository found only by generic file names
    let generic = d.join("code/generic");
    repo(&generic, &[("README.md", ""), ("package.json", "")], &[("origin", "https://github.com/private/thing")]);
    let doc = doc_at(&d.join("plain.md"), "# Plain\n\nSee README.md and package.json.\n");
    let r = run(&doc, &[(d.join("code"), 2)]);
    assert!(r.cands.iter().any(|c| c.root.as_deref() == Some(generic.as_path()) && !c.cited), "{:?}", names(&r));
    assert_eq!(summary(&doc, None)["github"], Value::Null);
    // but it is about the repository the document lies in, also when the reader chose no workspace
    let shop = d.join("code/shop");
    repo(&shop, &[("cart.py", "")], &[("origin", "git@github.com:acme/shop.git")]);
    let inside = doc_at(&shop.join("spec.md"), "# Spec

The cart is in cart.py.
");
    let r = run(&inside, &[(d.join("code"), 2)]);
    assert!(r.cands.iter().any(|c| c.root.as_deref() == Some(shop.as_path()) && c.inside && !c.cited), "{:?}", names(&r));
    assert_eq!(summary(&inside, None)["github"], "github.com/acme/shop");
    fs::remove_dir_all(&d).unwrap();
}
