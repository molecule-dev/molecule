use std::{
    cmp::Ordering,
    collections::{BTreeSet, HashMap},
    io::{self, Cursor, Read, Write},
};

use chrono::{DateTime, SecondsFormat, Utc};
use flate2::{Compression, bufread::GzDecoder, write::GzEncoder};
use molecule_api::project_archive::{
    ARCHIVE_FORMAT_VERSION, ArchiveInput, Entry, Error, Manifest, Metadata, Part, Parts,
    Verification,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use tar::{Archive, Builder, Header};
use unicode_normalization::UnicodeNormalization;

use crate::{Options, failed};

const MANIFEST_PATH: &str = "manifest.json";
const PART_PREFIX: &str = "parts/";
const MAX_PARTS: usize = 50_000;

pub(crate) fn encode(input: ArchiveInput, options: Options) -> Result<(Manifest, Vec<u8>), Error> {
    let ArchiveInput {
        project_id,
        mut parts,
        metadata,
        min_parts,
        required_paths,
    } = input;
    if project_id.is_empty() {
        return Err(Error::InvalidInput);
    }
    let minimum = min_parts.unwrap_or(usize::from(!options.allow_empty));
    if minimum == 0 && !options.allow_empty {
        return Err(Error::InvalidInput);
    }
    if parts.len() < minimum {
        return Err(Error::MissingPart);
    }
    validate_paths(&parts)?;
    for path in &required_paths {
        if !parts.iter().any(|part| &part.path == path) {
            return Err(Error::MissingPart);
        }
    }
    parts.sort_by(|left, right| lexical(&left.path, &right.path));
    let length = bytes_of(&parts)?;
    if length > options.max_uncompressed_bytes as u64 {
        return Err(Error::SizeLimit);
    }
    let mut manifest = Manifest {
        format_version: ARCHIVE_FORMAT_VERSION,
        project_id,
        created_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        parts: Parts {
            count: parts.len() as u64,
            bytes: length,
            sha256: String::new(),
        },
        entries: parts
            .iter()
            .map(|part| Entry {
                path: part.path.clone(),
                bytes: part.content.len() as u64,
                kind: part.kind.clone(),
                meta: part.meta.clone(),
            })
            .collect(),
        metadata,
    };
    manifest.parts.sha256 = digest(&manifest, &parts)?;
    let gzip = GzEncoder::new(
        Limited::new(Vec::new(), options.max_artifact_bytes),
        Compression::default(),
    );
    let mut archive = Builder::new(Limited::new(gzip, options.max_uncompressed_bytes));
    let manifest_bytes = serde_json::to_vec(&manifest).map_err(|_| Error::InvalidArtifact)?;
    append(&mut archive, MANIFEST_PATH, 0o644, &manifest_bytes)?;
    for part in &parts {
        append(
            &mut archive,
            &format!("{PART_PREFIX}{}", part.path),
            mode(part.mode),
            &part.content,
        )?;
    }
    let compressed = archive
        .into_inner()
        .map_err(codec_error)?
        .inner
        .finish()
        .map_err(codec_error)?
        .inner;
    Ok((manifest, compressed))
}

pub(crate) fn decode(bytes: &[u8], options: Options) -> Result<(Manifest, Vec<Part>), Error> {
    let (manifest, mut parts) = unpack(bytes, options)?;
    validate_contents(&manifest, &mut parts)?;
    Ok((manifest, parts))
}

pub(crate) fn verify(
    bytes: &[u8],
    options: Options,
    expected_parts: usize,
    mut report: Verification,
) -> Verification {
    let (manifest, mut parts) = match unpack(bytes, options) {
        Ok(value) => value,
        Err(error) => return failed(report, error),
    };
    report.manifest_parsed = true;
    report.entries_matched =
        manifest.parts.count == expected_parts as u64 && parts.len() == expected_parts;
    if !report.entries_matched {
        return failed(report, Error::InvalidArtifact);
    }
    match validate_contents(&manifest, &mut parts) {
        Ok(()) => {
            report.digest_matched = true;
            report
        }
        Err(error) => failed(report, error),
    }
}

fn append(
    writer: &mut Builder<impl Write>,
    path: &str,
    mode: u32,
    bytes: &[u8],
) -> Result<(), Error> {
    let mut header = Header::new_ustar();
    header.set_path(path).map_err(|_| Error::UnsafePath)?;
    header.set_entry_type(tar::EntryType::Regular);
    header.set_mode(mode);
    header.set_size(bytes.len() as u64);
    header.set_uid(0);
    header.set_gid(0);
    header.set_mtime(0);
    header.set_cksum();
    writer.append(&header, bytes).map_err(codec_error)
}

fn unpack(bytes: &[u8], options: Options) -> Result<(Manifest, Vec<Part>), Error> {
    if bytes.len() > options.max_artifact_bytes {
        return Err(Error::SizeLimit);
    }
    let mut gzip = GzDecoder::new(Cursor::new(bytes));
    let mut tar = Vec::new();
    (&mut gzip)
        .take((options.max_uncompressed_bytes as u64).saturating_add(1))
        .read_to_end(&mut tar)
        .map_err(codec_error)?;
    if tar.len() > options.max_uncompressed_bytes {
        return Err(Error::SizeLimit);
    }
    if gzip.into_inner().position() != bytes.len() as u64 {
        return Err(Error::InvalidArtifact);
    }
    if tar.is_empty() || tar.len() % 512 != 0 {
        return Err(Error::InvalidArtifact);
    }
    let mut archive = Archive::new(Cursor::new(tar.as_slice()));
    let mut manifest = None;
    let mut parts = Vec::new();
    for entry in archive.entries().map_err(codec_error)?.raw(true) {
        let mut entry = entry.map_err(codec_error)?;
        if entry.header().as_ustar().is_none() || !entry.header().entry_type().is_file() {
            return Err(Error::InvalidArtifact);
        }
        let path = std::str::from_utf8(&entry.path_bytes())
            .map_err(|_| Error::UnsafePath)?
            .to_owned();
        validate_path(&path)?;
        if entry.size() > options.max_uncompressed_bytes as u64 {
            return Err(Error::SizeLimit);
        }
        let mut content = Vec::new();
        entry.read_to_end(&mut content).map_err(codec_error)?;
        if path == MANIFEST_PATH {
            if manifest.is_some() {
                return Err(Error::DuplicatePath);
            }
            manifest = Some(serde_json::from_slice(&content).map_err(|_| Error::InvalidArtifact)?);
        } else {
            if parts.len() >= MAX_PARTS {
                return Err(Error::SizeLimit);
            }
            let path = path
                .strip_prefix(PART_PREFIX)
                .ok_or(Error::InvalidArtifact)?
                .to_owned();
            validate_path(&path)?;
            let permissions = entry.header().mode().map_err(codec_error)?;
            parts.push(Part {
                path,
                content,
                mode: Some(mode(Some(permissions))),
                kind: None,
                meta: None,
            });
        }
    }
    let consumed = archive.into_inner().position() as usize;
    if tar.len().saturating_sub(consumed) < 512 || tar[consumed..].iter().any(|byte| *byte != 0) {
        return Err(Error::InvalidArtifact);
    }
    let manifest: Manifest = manifest.ok_or(Error::InvalidArtifact)?;
    if manifest.format_version != ARCHIVE_FORMAT_VERSION {
        return Err(Error::UnsupportedFormat);
    }
    if manifest.project_id.is_empty() || DateTime::parse_from_rfc3339(&manifest.created_at).is_err()
    {
        return Err(Error::InvalidArtifact);
    }
    Ok((manifest, parts))
}

fn validate_contents(manifest: &Manifest, parts: &mut [Part]) -> Result<(), Error> {
    validate_paths(parts)?;
    if manifest.parts.count != parts.len() as u64 || manifest.parts.bytes != bytes_of(parts)? {
        return Err(Error::InvalidArtifact);
    }
    let entries: HashMap<_, _> = manifest
        .entries
        .iter()
        .map(|entry| (entry.path.as_str(), entry))
        .collect();
    if entries.len() != parts.len() || manifest.entries.len() != parts.len() {
        return Err(Error::InvalidArtifact);
    }
    for part in parts.iter_mut() {
        let entry = entries
            .get(part.path.as_str())
            .ok_or(Error::InvalidArtifact)?;
        if entry.bytes != part.content.len() as u64 {
            return Err(Error::InvalidArtifact);
        }
        part.kind = entry.kind.clone();
        part.meta = entry.meta.clone();
    }
    if digest(manifest, parts)? != manifest.parts.sha256 {
        return Err(Error::InvalidArtifact);
    }
    parts.sort_by(|left, right| lexical(&left.path, &right.path));
    Ok(())
}

fn digest(manifest: &Manifest, parts: &[Part]) -> Result<String, Error> {
    let mut sorted: Vec<_> = parts.iter().collect();
    sorted.sort_by(|left, right| lexical(&left.path, &right.path));
    let mut hash = Sha256::new();
    for part in &sorted {
        hash.update(part.path.as_bytes());
        hash.update(b"\0");
        hash.update(format!("{:o}", mode(part.mode)));
        hash.update(b"\0");
        hash.update(part.content.len().to_string());
        hash.update(b"\0");
        hash.update(&part.content);
        hash.update(b"\0");
    }
    let entries: Vec<_> = sorted
        .into_iter()
        .map(|part| {
            json!([
                part.path,
                part.content.len(),
                part.kind,
                sorted_meta(part.meta.as_ref())
            ])
        })
        .collect();
    let header = json!([
        manifest.format_version,
        manifest.project_id,
        manifest.created_at,
        manifest.parts.count,
        manifest.parts.bytes,
        sorted_meta(manifest.metadata.as_ref())
    ]);
    for (marker, value) in [
        (b"\0manifest-entries\0".as_slice(), json!(entries)),
        (b"\0manifest-header\0".as_slice(), header),
    ] {
        let bytes = serde_json::to_vec(&value).map_err(|_| Error::InvalidArtifact)?;
        hash.update(marker);
        hash.update(bytes.len().to_string());
        hash.update(b"\0");
        hash.update(bytes);
    }
    Ok(hex::encode(hash.finalize()))
}

fn sorted_meta(value: Option<&Metadata>) -> Option<Vec<(&str, &str)>> {
    let mut pairs: Vec<_> = value?
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    pairs.sort_by(|first, second| lexical(first.0, second.0));
    Some(pairs)
}

fn lexical(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn validate_paths(parts: &[Part]) -> Result<(), Error> {
    if parts.len() > MAX_PARTS {
        return Err(Error::SizeLimit);
    }
    let mut unique = BTreeSet::new();
    for part in parts {
        validate_path(&part.path)?;
        let key = part.path.nfc().collect::<String>().to_lowercase();
        if !unique.insert(key) {
            return Err(Error::DuplicatePath);
        }
    }
    for path in &unique {
        for (end, _) in path.match_indices('/') {
            if unique.contains(&path[..end]) {
                return Err(Error::DuplicatePath);
            }
        }
    }
    Ok(())
}

fn validate_path(path: &str) -> Result<(), Error> {
    let drive = matches!(path.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic());
    if drive
        || path.contains(['\\', '\0'])
        || path.split('/').any(|segment| {
            matches!(segment, "" | "." | "..")
                || segment.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') != segment
        })
    {
        return Err(Error::UnsafePath);
    }
    Ok(())
}

fn bytes_of(parts: &[Part]) -> Result<u64, Error> {
    parts.iter().try_fold(0_u64, |total, part| {
        total
            .checked_add(part.content.len() as u64)
            .ok_or(Error::SizeLimit)
    })
}

fn mode(permission: Option<u32>) -> u32 {
    permission.unwrap_or(0o644) & 0o777
}

fn codec_error(error: io::Error) -> Error {
    if error.kind() == io::ErrorKind::FileTooLarge {
        Error::SizeLimit
    } else {
        Error::InvalidArtifact
    }
}

struct Limited<W> {
    inner: W,
    remaining: usize,
}

impl<W> Limited<W> {
    fn new(inner: W, remaining: usize) -> Self {
        Self { inner, remaining }
    }
}

impl<W: Write> Write for Limited<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > self.remaining {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        let written = self.inner.write(bytes)?;
        self.remaining -= written;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}
