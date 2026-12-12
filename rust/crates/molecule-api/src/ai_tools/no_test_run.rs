//! Classifier for test-runner invocations that print information and execute no tests.

use std::sync::LazyLock;

use fancy_regex::Regex as FancyRegex;
use regex_lite::Regex;

use super::command_position::command_segments;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Runner {
    Playwright,
    Vitest,
    Hurl,
}

fn runner_of(program: &str) -> Option<Runner> {
    match program {
        "playwright" => Some(Runner::Playwright),
        "vitest" => Some(Runner::Vitest),
        "hurl" => Some(Runner::Hurl),
        _ => None,
    }
}

const PLAYWRIGHT_INFO_SUBCOMMANDS: &[&str] = &[
    "show-report",
    "show-trace",
    "codegen",
    "install",
    "merge-reports",
];

const NO_TEST_PROGRAMS: &[&str] = &[
    "[",
    "[[",
    ":",
    "awk",
    "base64",
    "basename",
    "case",
    "cat",
    "cd",
    "chmod",
    "chown",
    "column",
    "comm",
    "cp",
    "cut",
    "date",
    "df",
    "diff",
    "dirname",
    "do",
    "done",
    "du",
    "echo",
    "egrep",
    "else",
    "env",
    "esac",
    "export",
    "expr",
    "false",
    "fgrep",
    "fi",
    "file",
    "fold",
    "for",
    "grep",
    "head",
    "hostname",
    "id",
    "if",
    "jq",
    "kill",
    "less",
    "ln",
    "ls",
    "md5sum",
    "mkdir",
    "mktemp",
    "more",
    "mv",
    "nl",
    "od",
    "paste",
    "printf",
    "pwd",
    "readlink",
    "realpath",
    "rev",
    "rm",
    "rmdir",
    "seq",
    "set",
    "sha256sum",
    "sleep",
    "sort",
    "stat",
    "tac",
    "tail",
    "tee",
    "test",
    "then",
    "touch",
    "tr",
    "true",
    "type",
    "uname",
    "uniq",
    "unset",
    "until",
    "wait",
    "wc",
    "which",
    "while",
    "whoami",
    "xxd",
];

static PLAYWRIGHT_NO_RUN_FLAGS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"(?:^|\s)--list(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)--dry-run(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)--help(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)-h(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)--version(?:\s|$)").expect("valid regex"),
    ]
});

static VITEST_NO_RUN_FLAGS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"(?:^|\s)--list(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)--help(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)-h(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)--version(?:\s|$)").expect("valid regex"),
    ]
});

static HURL_NO_RUN_FLAGS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"(?:^|\s)--help(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)-h(?:\s|$)").expect("valid regex"),
        Regex::new(r"(?:^|\s)--version(?:\s|$)").expect("valid regex"),
    ]
});

static HEREDOC_RE: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(r#"(?:^|(?<=[\n;&|]))[^\n;&|]*<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b"#)
        .expect("valid regex")
});

fn informational(runner: Runner, after: &str) -> bool {
    let first = after.split_whitespace().next().unwrap_or("");
    if runner == Runner::Playwright && PLAYWRIGHT_INFO_SUBCOMMANDS.contains(&first) {
        return true;
    }
    if runner == Runner::Vitest && first == "list" {
        return true;
    }
    let flags = match runner {
        Runner::Playwright => &*PLAYWRIGHT_NO_RUN_FLAGS,
        Runner::Vitest => &*VITEST_NO_RUN_FLAGS,
        Runner::Hurl => &*HURL_NO_RUN_FLAGS,
    };
    flags.iter().any(|re| re.is_match(after))
}

/// Returns `true` when `command` invokes at least one test runner and every such
/// invocation is informational only (no tests executed, and no unknown script runs).
pub fn command_runs_no_tests(command: &str) -> bool {
    if command.trim().is_empty() {
        return false;
    }
    let stripped = if command.contains("<<") {
        HEREDOC_RE.replace_all(command, " ").into_owned()
    } else {
        command.to_string()
    };
    let mut invocations = 0usize;
    for segment in command_segments(&stripped) {
        match runner_of(&segment.program) {
            None => {
                if !NO_TEST_PROGRAMS.contains(&segment.program.as_str()) {
                    return false;
                }
            }
            Some(runner) => {
                invocations += 1;
                if !informational(runner, &segment.args.join(" ")) {
                    return false;
                }
            }
        }
    }
    invocations > 0
}
