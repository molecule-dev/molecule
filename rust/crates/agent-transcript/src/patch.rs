use molecule_api::agent_transcript::{FileWrite, WriteKind};

const START: &str = "*** Begin Patch";
const END: &str = "*** End Patch";

fn raw_patches(mut input: &str) -> Vec<&str> {
    let mut patches = Vec::new();
    while let Some(start) = input.find(START) {
        let patch = &input[start..];
        let Some(end) = patch.find(END) else { break };
        let (value, rest) = patch.split_at(end + END.len());
        patches.push(value);
        input = rest;
    }
    patches
}

pub(crate) fn tool_writes(input: &str) -> Vec<FileWrite> {
    let mut start = None;
    let mut escaped = false;
    let mut writes = Vec::new();
    for (index, byte) in input.bytes().enumerate() {
        if let Some(open) = start {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                let literal = &input[open..=index];
                if literal.contains(START) {
                    if let Ok(decoded) = serde_json::from_str::<String>(literal) {
                        writes.extend(raw_patches(&decoded).into_iter().flat_map(patch_writes));
                    }
                }
                start = None;
            }
        } else if byte == b'"' {
            start = Some(index);
        }
    }
    if writes.is_empty() {
        writes.extend(raw_patches(input).into_iter().flat_map(patch_writes));
    }
    writes
}

pub(crate) fn patch_writes(patch: &str) -> Vec<FileWrite> {
    let mut writes = Vec::new();
    let mut current: Option<(FileWrite, Vec<&str>)> = None;
    let finish = |current: &mut Option<(FileWrite, Vec<&str>)>, writes: &mut Vec<FileWrite>| {
        if let Some((mut file, lines)) = current.take() {
            file.text = lines.join("\n");
            writes.push(file);
        }
    };
    for line in patch.lines() {
        let entry = line
            .strip_prefix("*** Add File: ")
            .map(|path| (path, WriteKind::Create))
            .or_else(|| {
                line.strip_prefix("*** Update File: ")
                    .map(|path| (path, WriteKind::Edit))
            });
        if let Some((path, kind)) = entry {
            finish(&mut current, &mut writes);
            current = Some((
                FileWrite {
                    path: path.trim().to_owned(),
                    kind,
                    text: String::new(),
                    complete: true,
                },
                Vec::new(),
            ));
        } else if line.starts_with("***") && !line.starts_with("*** Move to: ") {
            finish(&mut current, &mut writes);
        } else if let (Some((_, lines)), Some(added)) = (&mut current, line.strip_prefix('+')) {
            lines.push(added);
        }
    }
    finish(&mut current, &mut writes);
    writes
}
