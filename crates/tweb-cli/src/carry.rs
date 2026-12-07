//! `web.session.carry`: the laptop's signed-in cookies for chosen domains, into a tweb pane on a
//! warren workspace. Design: `docs/design/session-carry.md`.
//!
//! The pieces here are the ones that need no browser:
//!
//! - which domains a workspace may receive (`[carry.workspaces.<ws>]` in config.toml) and which
//!   ones are refused whatever the list says (corporate sign-in);
//! - the transport: `warren ssh <ws> -- "tweb __session-import"`, the same link `tweb watch`
//!   uses, with the cookies on its stdin and nowhere else;
//! - the workspace end, which hands the cookies to its pane's engine and prints counts.
//!
//! The laptop engine does the rest (reading the cookies, the confirmation bar, presence), because
//! only it holds the profile and the pane's tty.

use std::io::{BufRead, Read, Write};
use std::path::PathBuf;
use std::process::Stdio;

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use crate::watch::{remote_tweb, shell_quote, Target};

/// Sign-in domains refused even when a workspace's list names them. A corporate session used from
/// another address can be taken for a stolen one and signed out (§4.7 table), and these carry the
/// person's whole company identity rather than one site's. `allow_sso` lifts one, entry by entry.
pub const SSO_DOMAINS: &[&str] = &[
    "google.com",
    "googleusercontent.com",
    "youtube.com",
    "okta.com",
    "oktapreview.com",
    "okta-emea.com",
    "login.microsoftonline.com",
    "live.com",
    "slack.com",
];

/// A cookie list larger than this on stdin is refused rather than read into memory.
const MAX_IMPORT_BYTES: u64 = 8 * 1024 * 1024;

/// What the config allows for one workspace.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Allowance {
    pub domains: Vec<String>,
    pub allow_sso: Vec<String>,
}

fn normalize(entry: &str) -> String {
    entry.trim().to_ascii_lowercase()
}

fn host_of(entry: &str) -> &str {
    entry.strip_prefix('.').unwrap_or(entry)
}

/// Whether `entry` (a host, or `.domain` for the domain and every subdomain) covers `request`.
fn covers(entry: &str, request: &str) -> bool {
    let request_host = host_of(request);
    match entry.strip_prefix('.') {
        Some(base) => request_host == base || request_host.ends_with(&format!(".{base}")),
        None => request == entry,
    }
}

/// Whether a request touches a sign-in domain: the request's host is one, sits under one, or is a
/// parent of one (`.com` would carry them all).
fn is_sso(request: &str) -> bool {
    let host = host_of(request);
    SSO_DOMAINS.iter().any(|sso| {
        host == *sso || host.ends_with(&format!(".{sso}")) || sso.ends_with(&format!(".{host}"))
    })
}

/// The domains to carry, or why not. Pure, for the tests.
pub fn decide(requested: &[String], allowance: &Allowance, workspace: &str) -> Result<Vec<String>> {
    if requested.is_empty() {
        bail!("name at least one domain to carry");
    }
    let allow: Vec<String> = allowance.domains.iter().map(|d| normalize(d)).collect();
    let allow_sso: Vec<String> = allowance.allow_sso.iter().map(|d| normalize(d)).collect();
    let mut out = Vec::new();
    for raw in requested {
        let request = normalize(raw);
        if request.is_empty() || host_of(&request).is_empty() || !host_of(&request).contains('.') {
            bail!("`{raw}` is not a domain (use `example.com`, or `.example.com` for its subdomains too)");
        }
        if is_sso(&request) && !allow_sso.iter().any(|entry| entry == &request) {
            bail!(
                "`{raw}` is a corporate sign-in domain and is not carried: use `WARREN_SHARE_TWEB` \
                 (drive the laptop browser) or a handoff. To carry it anyway, the person adds \
                 `allow_sso = [\"{request}\"]` under [carry.workspaces.{workspace}] in {}",
                crate::config::path().display()
            );
        }
        if !allow.iter().any(|entry| covers(entry, &request)) {
            bail!(
                "`{raw}` is not allowed for workspace `{workspace}`: the person adds it to \
                 `domains` under [carry.workspaces.{workspace}] in {}",
                crate::config::path().display()
            );
        }
        if !out.contains(&request) {
            out.push(request);
        }
    }
    Ok(out)
}

fn string_list(table: &toml_edit::Item, key: &str) -> Vec<String> {
    table
        .get(key)
        .and_then(toml_edit::Item::as_array)
        .map(|array| {
            array
                .iter()
                .filter_map(|value| value.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// `[carry.workspaces.<ws>]` from config text.
pub fn allowance_from(text: &str, workspace: &str) -> Result<Allowance> {
    let doc: toml_edit::DocumentMut = text.parse().context("config.toml is not valid TOML")?;
    let Some(table) = doc
        .get("carry")
        .and_then(|carry| carry.get("workspaces"))
        .and_then(|workspaces| workspaces.get(workspace))
    else {
        return Ok(Allowance::default());
    };
    Ok(Allowance {
        domains: string_list(table, "domains"),
        allow_sso: string_list(table, "allow_sso"),
    })
}

fn allowance(workspace: &str) -> Result<Allowance> {
    let path = crate::config::path();
    match std::fs::read_to_string(&path) {
        Ok(text) => allowance_from(&text, workspace).with_context(|| path.display().to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Allowance::default()),
        Err(error) => Err(error).with_context(|| format!("reading {}", path.display())),
    }
}

/// `tweb __carry-plan <ws> <domain>…`: the laptop engine asks which domains may go. Prints JSON.
/// `sso` names the allowed ones that are sign-in domains (lifted by `allow_sso`): the engine asks
/// about those every time, grant or not.
pub fn plan(workspace: &str, domains: &[String]) -> Result<()> {
    let allowed = decide(domains, &allowance(workspace)?, workspace)?;
    println!("{}", plan_json(workspace, &allowed));
    Ok(())
}

fn plan_json(workspace: &str, allowed: &[String]) -> Value {
    let sso: Vec<&String> = allowed.iter().filter(|domain| is_sso(domain)).collect();
    json!({ "workspace": workspace, "domains": allowed, "sso": sso })
}

/// The longest grant `--grant` asks for: a working day. The engine holds the same cap.
pub const GRANT_MAX_SECONDS: u64 = 12 * 60 * 60;

/// `--grant`: `90s`, `30m`, `12h`, or bare seconds. For clap's `value_parser`.
pub fn parse_grant(text: &str) -> std::result::Result<u64, String> {
    let text = text.trim();
    let (number, unit) = match text.char_indices().last() {
        Some((index, unit)) if unit.is_ascii_alphabetic() => (&text[..index], Some(unit)),
        _ => (text, None),
    };
    let value: u64 = number
        .parse()
        .map_err(|_| format!("`{text}` is not a duration (use 90s, 30m or 12h)"))?;
    let seconds = match unit {
        None | Some('s') => value,
        Some('m') => value.saturating_mul(60),
        Some('h') => value.saturating_mul(3600),
        Some(_) => return Err(format!("`{text}` is not a duration (use 90s, 30m or 12h)")),
    };
    if seconds == 0 {
        return Err("a grant has to last at least a second".into());
    }
    if seconds > GRANT_MAX_SECONDS {
        return Err(format!(
            "a grant lasts at most {}h",
            GRANT_MAX_SECONDS / 3600
        ));
    }
    Ok(seconds)
}

fn duration_text(seconds: u64) -> String {
    let (hours, minutes, secs) = (seconds / 3600, seconds % 3600 / 60, seconds % 60);
    match (hours, minutes) {
        (0, 0) => format!("{secs}s"),
        (0, _) => format!("{minutes}m"),
        _ => format!("{hours}h{minutes:02}m"),
    }
}

/// Where `__carry-push` sends to: `TWEB_CARRY_VIA`, or the warren workspace itself. Like
/// `tweb watch --via`, it is a command prefix that receives the remote command as one argument
/// and runs it on the workspace (`ssh host`, `sh -c` for this machine in tests).
fn push_target(workspace: &str) -> Target {
    match std::env::var("TWEB_CARRY_VIA") {
        Ok(via) if !via.trim().is_empty() => Target::Via(via),
        _ => Target::Via(warren_via(workspace)),
    }
}

/// `warren ssh` joins everything after `--` and hands it to the workspace's `bash -lc`, so the
/// remote command goes as one string (`watch::remote_tweb` passes it as `"$1"`). `--no-companions`
/// keeps a command run from tmux from contending with the person's own login for its lock.
fn warren_via(workspace: &str) -> String {
    format!("warren ssh --no-companions {} --", shell_quote(workspace))
}

fn import_receipt(stdout: &[u8]) -> Option<Value> {
    let stdout = String::from_utf8_lossy(stdout);
    let reply = stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<Value>(line.trim()).ok())?;
    // A workspace can echo its input. Only forward counts and a numeric tmux pane ID.
    let imported = reply.get("imported")?.as_u64()?;
    let failed = reply.get("failed")?.as_u64()?;
    let pane = reply
        .get("pane")
        .and_then(Value::as_str)
        .and_then(|pane| pane.strip_prefix('%'))
        .and_then(|pane| pane.parse::<u32>().ok())
        .map(|pane| format!("%{pane}"));
    Some(json!({ "imported": imported, "failed": failed, "pane": pane }))
}

/// `tweb __carry-push <ws> [--to-pane P]`: the engine writes the cookie line on stdin; this sends
/// it to the workspace's `tweb __session-import` on that process's stdin, and prints its answer.
///
/// The cookies are never an argument: `ps` shows every process's arguments to every user.
pub fn push(workspace: &str, to_pane: Option<&str>) -> Result<()> {
    let mut payload = Vec::new();
    std::io::stdin()
        .take(MAX_IMPORT_BYTES + 1)
        .read_to_end(&mut payload)?;
    if payload.len() as u64 > MAX_IMPORT_BYTES {
        bail!("the cookie list is larger than {MAX_IMPORT_BYTES} bytes");
    }
    let target = push_target(workspace);
    let mut child = remote_tweb(&target, "__session-import", to_pane)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("cannot reach workspace `{workspace}`"))?;
    {
        let mut stdin = child.stdin.take().context("import stdin")?;
        stdin.write_all(&payload)?;
        if !payload.ends_with(b"\n") {
            stdin.write_all(b"\n")?;
        }
    }
    let output = child.wait_with_output()?;
    if !output.status.success() {
        if String::from_utf8_lossy(&output.stderr)
            .contains("unrecognized subcommand '__session-import'")
        {
            bail!(
                "the tweb on `{workspace}` does not know `__session-import`; update tweb \
                 there and reopen its pane"
            );
        }
        bail!("the import on `{workspace}` failed ({})", output.status);
    }
    let receipt = import_receipt(&output.stdout)
        .with_context(|| format!("the import on `{workspace}` returned no valid receipt"))?;
    println!("{receipt}");
    Ok(())
}

/// Where carries are recorded: time, workspace, pane, domains and counts. Never a value.
pub fn audit_path() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/state/tweb/carry.log")
}

fn audit(entry: &Value) {
    let path = audit_path();
    if let Some(parent) = path.parent() {
        // ok: an audit directory that cannot be made is reported by the open below.
        let _ = std::fs::create_dir_all(parent);
    }
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut file| writeln!(file, "{entry}"));
    if let Err(error) = written {
        eprintln!(
            "tweb: could not record the carry in {}: {error}",
            path.display()
        );
    }
}

/// The domains of a cookie list, deduplicated, for the record and the answer.
fn domains_of(cookies: &[Value]) -> Vec<String> {
    let mut domains: Vec<String> = Vec::new();
    for cookie in cookies {
        let domain = cookie
            .get("domain")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                cookie
                    .get("url")
                    .and_then(Value::as_str)
                    .and_then(|url| url::Url::parse(url).ok())
                    .and_then(|url| url.host_str().map(str::to_string))
            })
            .unwrap_or_default();
        if !domain.is_empty() && !domains.contains(&domain) {
            domains.push(domain);
        }
    }
    domains
}

/// `tweb __session-import [--pane P]` on the workspace: one JSON line on stdin, into the pane's
/// engine. Prints counts only.
pub fn import(pane: Option<&str>) -> Result<()> {
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .take(MAX_IMPORT_BYTES + 1)
        .read_line(&mut line)?;
    if line.len() as u64 > MAX_IMPORT_BYTES {
        bail!("the cookie list is larger than {MAX_IMPORT_BYTES} bytes");
    }
    let payload: Value =
        serde_json::from_str(line.trim()).context("the cookie list is not one JSON line")?;
    let cookies = payload
        .get("cookies")
        .and_then(Value::as_array)
        .cloned()
        .context("the cookie list has no `cookies` array")?;
    let domains = domains_of(&cookies);
    let result = crate::agent::request(pane, "carry-import", json!({ "cookies": cookies }));
    let (imported, failed) = match &result {
        Ok(value) => (
            value.get("imported").and_then(Value::as_u64).unwrap_or(0),
            value.get("failed").and_then(Value::as_u64).unwrap_or(0),
        ),
        Err(_) => (0, cookies.len() as u64),
    };
    audit(&json!({
        "at": chrono_now(),
        "side": "workspace",
        "from": payload.get("from").cloned().unwrap_or(Value::Null),
        "pane": pane,
        "domains": domains,
        "count": cookies.len(),
        "imported": imported,
        "failed": failed,
        "ok": result.is_ok() && failed == 0 && imported == cookies.len() as u64,
    }));
    let value = result?;
    println!(
        "{}",
        json!({ "imported": imported, "failed": failed, "domains": domains, "pane": value.get("pane") })
    );
    Ok(())
}

/// Seconds since the epoch, as the record's time. A string would need a date crate for nothing.
fn chrono_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

/// `tweb session carry <ws> <domain>…`: asks the laptop pane's engine to carry. From a workspace
/// this runs through `tweb-laptop`, which points the agent socket at the laptop and sets
/// `TWEB_AGENT_REMOTE=1`; the engine then checks the person is there before it asks them.
pub fn carry(
    workspace: &str,
    domains: &[String],
    pane: Option<&str>,
    to_pane: Option<&str>,
    grant: Option<u64>,
) -> Result<()> {
    let remote = std::env::var("TWEB_AGENT_REMOTE").is_ok_and(|value| value == "1");
    let result = crate::agent::request(
        pane,
        "carry",
        json!({
            "workspace": workspace,
            "domains": domains,
            "toPane": to_pane,
            "remote": remote,
            "grantSeconds": grant,
        }),
    )?;
    let carried = result.get("carried").and_then(Value::as_u64).unwrap_or(0);
    let failed = result
        .get("failed")
        .and_then(Value::as_u64)
        .context("the engine did not report how many imports failed")?;
    let skipped = result.get("skipped").and_then(Value::as_u64).unwrap_or(0);
    let into = result
        .get("pane")
        .and_then(Value::as_str)
        .map(|pane| format!(" (pane {pane})"))
        .unwrap_or_default();
    if failed > 0 {
        bail!("carried {carried} cookies to {workspace}{into}; {failed} failed");
    }
    println!(
        "carried {carried} cookie{} for {} to {workspace}{into}{}{}",
        if carried == 1 { "" } else { "s" },
        domains.join(", "),
        if skipped > 0 {
            format!("; {skipped} skipped (partitioned)")
        } else {
            String::new()
        },
        grant_note(&result)
    );
    Ok(())
}

/// What the answer says about grants: one used, one made, or nothing.
fn grant_note(result: &Value) -> String {
    let Some(grant) = result.get("grant").filter(|grant| grant.is_object()) else {
        return String::new();
    };
    let left = grant
        .get("secondsLeft")
        .and_then(Value::as_u64)
        .map(duration_text)
        .unwrap_or_else(|| "?".into());
    if grant.get("created").and_then(Value::as_bool) == Some(true) {
        format!("; granted for {left}")
    } else {
        format!("; allowed by a grant ({left} left)")
    }
}

/// `tweb session grants`: the laptop engine's grants, one per line.
pub fn grants(pane: Option<&str>) -> Result<()> {
    let result = crate::agent::request(pane, "carry-grants", json!({}))?;
    let list = result
        .get("grants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if list.is_empty() {
        println!("no grants");
    }
    for grant in list {
        let domains: Vec<&str> = grant
            .get("domains")
            .and_then(Value::as_array)
            .map(|domains| domains.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        println!(
            "{}\t{}\t{} left",
            grant
                .get("workspace")
                .and_then(Value::as_str)
                .unwrap_or("?"),
            domains.join(", "),
            duration_text(
                grant
                    .get("secondsLeft")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
            )
        );
    }
    Ok(())
}

/// `tweb session revoke [<ws>]`: takes grants back.
pub fn revoke(workspace: Option<&str>, pane: Option<&str>) -> Result<()> {
    let result = crate::agent::request(pane, "carry-revoke", json!({ "workspace": workspace }))?;
    let revoked = result.get("revoked").and_then(Value::as_u64).unwrap_or(0);
    println!(
        "revoked {revoked} grant{}",
        if revoked == 1 { "" } else { "s" }
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allow(domains: &[&str], sso: &[&str]) -> Allowance {
        Allowance {
            domains: domains.iter().map(|d| d.to_string()).collect(),
            allow_sso: sso.iter().map(|d| d.to_string()).collect(),
        }
    }

    fn req(domains: &[&str]) -> Vec<String> {
        domains.iter().map(|d| d.to_string()).collect()
    }

    #[test]
    fn only_listed_domains_and_their_subdomains_are_carried() {
        let list = allow(&[".airbusan.com", "samsungfire.com"], &[]);
        assert_eq!(
            decide(
                &req(&[".airbusan.com", "www.airbusan.com", "samsungfire.com"]),
                &list,
                "default"
            )
            .unwrap(),
            req(&[".airbusan.com", "www.airbusan.com", "samsungfire.com"])
        );
        // A host entry is that host only.
        assert!(decide(&req(&["www.samsungfire.com"]), &list, "default").is_err());
        assert!(decide(&req(&["example.com"]), &list, "default").is_err());
        assert!(decide(&req(&[]), &list, "default").is_err());
        assert!(decide(&req(&["com"]), &list, "default").is_err());
    }

    #[test]
    fn sign_in_domains_are_refused_even_when_listed() {
        let list = allow(&[".google.com", ".okta.com", ".microsoftonline.com"], &[]);
        // `.microsoftonline.com` is a parent of a sign-in host, so it would carry that one too.
        for domain in [
            ".google.com",
            "accounts.google.com",
            "sendbird.okta.com",
            ".microsoftonline.com",
        ] {
            let error = decide(&req(&[domain]), &list, "default")
                .unwrap_err()
                .to_string();
            assert!(error.contains("corporate sign-in"), "{domain}: {error}");
        }
    }

    #[test]
    fn allow_sso_lifts_exactly_the_entry_it_names() {
        let list = allow(&[".google.com"], &[".google.com"]);
        assert!(decide(&req(&[".google.com"]), &list, "default").is_ok());
        assert!(decide(&req(&["accounts.google.com"]), &list, "default").is_err());
    }

    #[test]
    fn the_allowance_is_read_per_workspace() {
        let text = r#"
[carry.workspaces.default]
domains = [".airbusan.com"]
allow_sso = []

[carry.workspaces.other]
domains = ["x.example.com"]
"#;
        assert_eq!(
            allowance_from(text, "default").unwrap(),
            allow(&[".airbusan.com"], &[])
        );
        assert_eq!(
            allowance_from(text, "other").unwrap(),
            allow(&["x.example.com"], &[])
        );
        assert_eq!(allowance_from(text, "none").unwrap(), Allowance::default());
    }

    #[test]
    fn the_push_goes_to_the_import_over_warren_with_nothing_but_the_pane_as_arguments() {
        let command = remote_tweb(
            &Target::Via(warren_via("default")),
            "__session-import",
            Some("%3"),
        )
        .unwrap();
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(command.get_program(), "sh");
        assert_eq!(
            args,
            [
                "-c",
                "exec warren ssh --no-companions 'default' -- \"$1\"",
                "tweb-watch",
                "tweb __session-import --pane '%3'"
            ]
        );
    }

    #[test]
    fn grants_parse_with_a_unit_and_stop_at_twelve_hours() {
        assert_eq!(parse_grant("90s"), Ok(90));
        assert_eq!(parse_grant("90"), Ok(90));
        assert_eq!(parse_grant("30m"), Ok(1800));
        assert_eq!(parse_grant("12h"), Ok(43_200));
        assert!(parse_grant("13h").is_err());
        assert!(parse_grant("0").is_err());
        assert!(parse_grant("1d").is_err());
        assert!(parse_grant("h").is_err());
        assert!(parse_grant("-5m").is_err());
    }

    #[test]
    fn the_plan_names_the_sign_in_domains_a_grant_may_not_cover() {
        let plan = plan_json("default", &req(&[".airbusan.com", "accounts.google.com"]));
        assert_eq!(plan["sso"], json!(["accounts.google.com"]));
        assert_eq!(
            plan_json("default", &req(&[".airbusan.com"]))["sso"],
            json!([])
        );
    }

    #[test]
    fn the_answer_says_whether_a_grant_was_used_or_made() {
        assert_eq!(grant_note(&json!({ "grant": null })), "");
        assert_eq!(
            grant_note(&json!({ "grant": { "secondsLeft": 43_200, "created": true } })),
            "; granted for 12h00m"
        );
        assert_eq!(
            grant_note(&json!({ "grant": { "secondsLeft": 125, "created": false } })),
            "; allowed by a grant (2m left)"
        );
    }

    #[test]
    fn domains_come_from_the_cookie_or_its_url() {
        let cookies = vec![
            json!({ "domain": ".airbusan.com", "name": "a" }),
            json!({ "url": "https://www.airbusan.com/", "name": "b" }),
            json!({ "domain": ".airbusan.com", "name": "c" }),
        ];
        assert_eq!(
            domains_of(&cookies),
            req(&[".airbusan.com", "www.airbusan.com"])
        );
    }

    #[test]
    fn import_receipt_discards_echoed_input_and_untrusted_pane_text() {
        let reply = br#"{"imported":2,"failed":1,"pane":"marker","cookies":[{"value":"marker"}]}"#;
        assert_eq!(
            import_receipt(reply),
            Some(json!({ "imported": 2, "failed": 1, "pane": null }))
        );
        assert_eq!(
            import_receipt(br#"{"imported":2,"failed":0,"pane":"%3"}"#),
            Some(json!({ "imported": 2, "failed": 0, "pane": "%3" }))
        );
        assert!(import_receipt(br#"{"imported":"marker","failed":0}"#).is_none());
    }
}
