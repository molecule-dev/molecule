//! Numbered edit excerpts and small-file echoes returned by `edit_file` and `write_file`.

/// Lines of unchanged context shown above and below each edited region.
pub const EDIT_EXCERPT_CONTEXT_LINES: usize = 3;

/// Maximum total lines rendered across all regions of an edit excerpt.
pub const EDIT_EXCERPT_MAX_LINES: usize = 60;

/// Maximum characters shown per single line in an excerpt before truncation.
pub const EDIT_EXCERPT_MAX_LINE_CHARS: usize = 240;

/// Maximum line count for echoing a file back from `write_file`.
pub const WRITE_ECHO_MAX_LINES: usize = 40;

/// Maximum character count for echoing a file back from `write_file`.
pub const WRITE_ECHO_MAX_CHARS: usize = 3000;

/// A half-open byte range `[start, end)` in a string.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CharSpan {
    pub start: usize,
    pub end: usize,
}

/// Number of lines in `content` (`split('\n').count()`, or 0 for empty string).
pub fn count_lines(content: &str) -> usize {
    if content.is_empty() {
        0
    } else {
        content.split('\n').count()
    }
}

/// The changed byte span in `after` relative to `before`, or `None` when equal.
pub fn changed_span(before: &str, after: &str) -> Option<CharSpan> {
    if before == after {
        return None;
    }
    let b = before.as_bytes();
    let a = after.as_bytes();
    let max_len = b.len().min(a.len());
    let mut prefix = 0;
    while prefix < max_len && b[prefix] == a[prefix] {
        prefix += 1;
    }
    while prefix > 0 && (!before.is_char_boundary(prefix) || !after.is_char_boundary(prefix)) {
        prefix -= 1;
    }
    let mut suffix = 0;
    while suffix < max_len - prefix && b[b.len() - 1 - suffix] == a[a.len() - 1 - suffix] {
        suffix += 1;
    }
    while suffix > 0
        && (!before.is_char_boundary(b.len() - suffix) || !after.is_char_boundary(a.len() - suffix))
    {
        suffix -= 1;
    }
    Some(CharSpan {
        start: prefix,
        end: a.len() - suffix,
    })
}

/// Fold a new change into previously recorded spans, maintaining coordinates in `after`.
pub fn add_change_span(spans: &[CharSpan], before: &str, after: &str) -> Vec<CharSpan> {
    let Some(change) = changed_span(before, after) else {
        return spans.to_vec();
    };
    let before_end = before.len() - (after.len() - change.end);
    let delta = after.len() as isize - before.len() as isize;
    let shift = |v: usize| -> usize { (v as isize + delta).max(0) as usize };

    let mut merged = change;
    let mut out = Vec::with_capacity(spans.len() + 1);
    for &span in spans {
        if span.end < change.start {
            out.push(span);
        } else if span.start > before_end {
            out.push(CharSpan {
                start: shift(span.start),
                end: shift(span.end),
            });
        } else {
            merged.start = merged.start.min(span.start);
            let shifted_end = if span.end > before_end {
                shift(span.end)
            } else {
                change.end
            };
            merged.end = merged.end.max(shifted_end);
        }
    }
    out.push(merged);
    out.sort_by_key(|s| s.start);
    out
}

fn line_at(line_starts: &[usize], offset: usize) -> usize {
    let mut lo = 0;
    let mut hi = line_starts.len().saturating_sub(1);
    while lo < hi {
        let mid = (lo + hi).div_ceil(2);
        if line_starts[mid] <= offset {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    lo + 1
}

fn numbered_lines(lines: &[&str], from: usize, to: usize) -> Vec<String> {
    let mut rows = Vec::with_capacity(to.saturating_sub(from) + 1);
    for n in from..=to {
        let text = lines.get(n - 1).copied().unwrap_or("");
        let char_count = text.chars().count();
        if char_count > EDIT_EXCERPT_MAX_LINE_CHARS {
            let cut: String = text.chars().take(EDIT_EXCERPT_MAX_LINE_CHARS).collect();
            rows.push(format!(
                "{n}: {cut}… (+{} chars)",
                char_count - EDIT_EXCERPT_MAX_LINE_CHARS
            ));
        } else {
            rows.push(format!("{n}: {text}"));
        }
    }
    rows
}

/// Render numbered edited regions with context, capped at [`EDIT_EXCERPT_MAX_LINES`].
pub fn render_edit_excerpt(content: &str, spans: &[CharSpan]) -> String {
    if spans.is_empty() || content.is_empty() {
        return String::new();
    }
    let lines: Vec<&str> = content.split('\n').collect();
    let mut line_starts = vec![0usize];
    for (idx, byte) in content.bytes().enumerate() {
        if byte == b'\n' {
            line_starts.push(idx + 1);
        }
    }

    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for &span in spans {
        let first = line_at(&line_starts, span.start);
        let last_offset = if span.end > span.start {
            span.end - 1
        } else {
            span.start
        };
        let last = line_at(&line_starts, last_offset);
        let from = first.saturating_sub(EDIT_EXCERPT_CONTEXT_LINES).max(1);
        let to = (last + EDIT_EXCERPT_CONTEXT_LINES).min(lines.len());
        if let Some(prev) = ranges.last_mut()
            && from <= prev.1 + 1
        {
            prev.1 = prev.1.max(to);
        } else {
            ranges.push((from, to));
        }
    }

    let mut budget = EDIT_EXCERPT_MAX_LINES;
    let mut rows: Vec<String> = Vec::new();
    let mut elided: Vec<String> = Vec::new();
    for (from, to) in ranges {
        if budget == 0 {
            if from == to {
                elided.push(from.to_string());
            } else {
                elided.push(format!("{from}-{to}"));
            }
            continue;
        }
        if !rows.is_empty() {
            rows.push("…".to_owned());
        }
        let size = to - from + 1;
        if size <= budget {
            rows.extend(numbered_lines(&lines, from, to));
            budget -= size;
            continue;
        }
        let head = budget.div_ceil(2).max(1);
        let tail = budget.saturating_sub(head);
        rows.extend(numbered_lines(&lines, from, from + head - 1));
        let gap_from = from + head;
        let gap_to = to - tail;
        rows.push(format!("… (lines {gap_from}-{gap_to} not shown)"));
        if tail > 0 {
            rows.extend(numbered_lines(&lines, gap_to + 1, to));
        }
        budget = 0;
    }
    if !elided.is_empty() {
        rows.push(format!(
            "… (also edited, not shown: lines {})",
            elided.join(", ")
        ));
    }
    rows.join("\n")
}

/// Numbered rendering of a small file for `write_file`, or `None` when over echo limits.
pub fn render_small_file(content: &str) -> Option<String> {
    let total = count_lines(content);
    if total == 0 || total > WRITE_ECHO_MAX_LINES || content.chars().count() > WRITE_ECHO_MAX_CHARS
    {
        return None;
    }
    let lines: Vec<&str> = content.split('\n').collect();
    Some(numbered_lines(&lines, 1, total).join("\n"))
}
