//! Bounded LCS line-diff counts for file-writing tools.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

const MAX_DIFF_CELLS: usize = 1 << 22;

/// Added and removed line counts computed by [`diff_line_count`].
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct LineDiff {
    pub added: usize,
    pub removed: usize,
}

fn ordered_common_lines(a: &[&str], b: &[&str]) -> usize {
    let mut occurrences: HashMap<&str, usize> = HashMap::with_capacity(a.len());
    for &line in a {
        *occurrences.entry(line).or_insert(0) += 1;
    }
    let mut position: HashMap<&str, usize> = HashMap::new();
    for (index, &line) in a.iter().enumerate() {
        if occurrences.get(line).copied() == Some(1) {
            position.insert(line, index);
        }
    }
    let mut tails: Vec<usize> = Vec::new();
    for &line in b {
        let Some(&at) = position.get(line) else {
            continue;
        };
        let pos = tails.partition_point(|&v| v < at);
        if pos == tails.len() {
            tails.push(at);
        } else {
            tails[pos] = at;
        }
    }
    tails.len()
}

fn lcs_length(a: &[&str], b: &[&str]) -> usize {
    if a.is_empty() || b.is_empty() {
        return 0;
    }
    if a.len().saturating_mul(b.len()) > MAX_DIFF_CELLS {
        return ordered_common_lines(a, b);
    }
    let (rows, cols) = if b.len() > a.len() { (b, a) } else { (a, b) };
    let mut previous = vec![0usize; cols.len() + 1];
    let mut current = vec![0usize; cols.len() + 1];
    for &line in rows {
        for (j, &col_line) in cols.iter().enumerate() {
            if line == col_line {
                current[j + 1] = previous[j] + 1;
            } else {
                current[j + 1] = previous[j + 1].max(current[j]);
            }
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[cols.len()]
}

/// Count truly added and removed lines between `old_lines` and `new_lines` using bounded LCS.
pub fn diff_line_count<S1: AsRef<str>, S2: AsRef<str>>(
    old_lines: &[S1],
    new_lines: &[S2],
) -> LineDiff {
    let old_refs: Vec<&str> = old_lines.iter().map(AsRef::as_ref).collect();
    let new_refs: Vec<&str> = new_lines.iter().map(AsRef::as_ref).collect();
    let old_len = old_refs.len();
    let new_len = new_refs.len();
    let shared = old_len.min(new_len);

    let mut prefix = 0;
    while prefix < shared && old_refs[prefix] == new_refs[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < shared - prefix
        && old_refs[old_len - 1 - suffix] == new_refs[new_len - 1 - suffix]
    {
        suffix += 1;
    }

    let common = prefix
        + suffix
        + lcs_length(
            &old_refs[prefix..old_len - suffix],
            &new_refs[prefix..new_len - suffix],
        );
    LineDiff {
        added: new_len - common,
        removed: old_len - common,
    }
}
