//! Shared lexical masking for JS/TS source inspection without executing a module.

/// Blank comments, strings, templates, and regex literals to spaces while keeping module
/// specifiers (`from '...'`, `require('...')`, `import '...'`) readable and preserving exact
/// byte offsets and newlines.
pub fn code_with_module_specifiers(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut out = bytes.to_vec();

    let blank_range = |buf: &mut [u8], from: usize, to: usize| {
        let end = to.min(buf.len());
        for byte in &mut buf[from.min(end)..end] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    };

    #[derive(Clone, Copy)]
    enum Frame {
        Code { braces: usize },
        Line,
        Block,
        Template,
        String { quote: u8, keep: bool },
        Regex { in_class: bool },
    }

    let is_regex_after = |b: u8| -> bool {
        matches!(
            b,
            0 | b'('
                | b'['
                | b'{'
                | b','
                | b';'
                | b':'
                | b'='
                | b'!'
                | b'&'
                | b'|'
                | b'?'
                | b'+'
                | b'-'
                | b'*'
                | b'%'
                | b'^'
                | b'~'
                | b'<'
                | b'>'
                | b'}'
        )
    };

    let mut stack = vec![Frame::Code { braces: 0 }];
    let mut last_code: u8 = 0;
    let mut last_word = String::new();
    let mut word = String::new();

    let specifier_ahead = |last_word: &str, last_code: u8| -> bool {
        (last_word == "from" && last_code == b'm')
            || (last_word == "import" && last_code == b't')
            || ((last_word == "require" || last_word == "import") && last_code == b'(')
    };

    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied().unwrap_or(0);
        let top = *stack.last().expect("lexical stack is non-empty");

        match top {
            Frame::Code { braces } => {
                if ch == b'/' && next == b'/' {
                    stack.push(Frame::Line);
                    blank_range(&mut out, i, i + 2);
                    i += 2;
                    continue;
                }
                if ch == b'/' && next == b'*' {
                    stack.push(Frame::Block);
                    blank_range(&mut out, i, i + 2);
                    i += 2;
                    continue;
                }
                if ch == b'\'' || ch == b'"' {
                    let keep = specifier_ahead(&last_word, last_code);
                    stack.push(Frame::String { quote: ch, keep });
                    if !keep {
                        out[i] = b' ';
                    }
                    i += 1;
                    continue;
                }
                if ch == b'`' {
                    stack.push(Frame::Template);
                    out[i] = b' ';
                    i += 1;
                    continue;
                }
                if ch == b'/' && is_regex_after(last_code) {
                    stack.push(Frame::Regex { in_class: false });
                    out[i] = b' ';
                    i += 1;
                    continue;
                }
                if braces > 0 {
                    if ch == b'{' {
                        if let Some(Frame::Code { braces: b }) = stack.last_mut() {
                            *b += 1;
                        }
                    } else if ch == b'}' {
                        let new_braces = braces - 1;
                        if new_braces == 0 {
                            stack.pop();
                            out[i] = b' ';
                            i += 1;
                            continue;
                        } else if let Some(Frame::Code { braces: b }) = stack.last_mut() {
                            *b = new_braces;
                        }
                    }
                }
                if ch.is_ascii_alphanumeric() || ch == b'_' || ch == b'$' {
                    word.push(char::from(ch));
                } else if !word.is_empty() {
                    last_word = std::mem::take(&mut word);
                }
                if !ch.is_ascii_whitespace() {
                    last_code = ch;
                }
                i += 1;
            }
            Frame::Line => {
                if ch == b'\n' {
                    stack.pop();
                    i += 1;
                    continue;
                }
                out[i] = b' ';
                i += 1;
            }
            Frame::Block => {
                if ch == b'*' && next == b'/' {
                    blank_range(&mut out, i, i + 2);
                    stack.pop();
                    i += 2;
                    continue;
                }
                if ch != b'\n' {
                    out[i] = b' ';
                }
                i += 1;
            }
            Frame::String { quote, keep } => {
                if ch == b'\\' {
                    let step = if i + 1 < bytes.len() { 2 } else { 1 };
                    if !keep {
                        blank_range(&mut out, i, i + step);
                    }
                    i += step;
                    continue;
                }
                if ch == quote {
                    if !keep {
                        out[i] = b' ';
                    }
                    stack.pop();
                    last_code = b'x';
                    i += 1;
                    continue;
                }
                if !keep && ch != b'\n' {
                    out[i] = b' ';
                }
                i += 1;
            }
            Frame::Template => {
                if ch == b'\\' {
                    let step = if i + 1 < bytes.len() { 2 } else { 1 };
                    blank_range(&mut out, i, i + step);
                    i += step;
                    continue;
                }
                if ch == b'`' {
                    out[i] = b' ';
                    stack.pop();
                    last_code = b'x';
                    i += 1;
                    continue;
                }
                if ch == b'$' && next == b'{' {
                    blank_range(&mut out, i, i + 2);
                    stack.push(Frame::Code { braces: 1 });
                    last_code = b'{';
                    i += 2;
                    continue;
                }
                if ch != b'\n' {
                    out[i] = b' ';
                }
                i += 1;
            }
            Frame::Regex { in_class } => {
                if ch == b'\\' {
                    let step = if i + 1 < bytes.len() { 2 } else { 1 };
                    blank_range(&mut out, i, i + step);
                    i += step;
                    continue;
                }
                if ch == b'[' {
                    if let Some(Frame::Regex { in_class: ic }) = stack.last_mut() {
                        *ic = true;
                    }
                } else if ch == b']' {
                    if let Some(Frame::Regex { in_class: ic }) = stack.last_mut() {
                        *ic = false;
                    }
                } else if ch == b'/' && !in_class {
                    out[i] = b' ';
                    stack.pop();
                    last_code = b'x';
                    i += 1;
                    while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                        out[i] = b' ';
                        i += 1;
                    }
                    continue;
                }
                if ch != b'\n' {
                    out[i] = b' ';
                }
                i += 1;
            }
        }
    }

    // All preserved segments are valid UTF-8 and every blanked byte is ASCII space (0x20),
    // so the resulting buffer is guaranteed valid UTF-8.
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}
