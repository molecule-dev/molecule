//! Explicit creation and storage of RSA signing material.

use std::{
    fs,
    io::{self, Read as _, Write as _},
    path::{Component, Path},
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64_STANDARD};
use molecule_api::{
    jwt::{Algorithm, JwtError},
    secrets::{Definition, Definitions},
};
use rand::rngs::OsRng;
use rsa::{
    RsaPrivateKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use tempfile::NamedTempFile;
use zeroize::Zeroizing;

use crate::{JsonWebToken, MAX_KEY_BYTES, MIN_RSA_BITS};

const PRIVATE_PEM: &str = "jwt_private_key.pem";
const PUBLIC_PEM: &str = "jwt_public_key.pem";

/// Register the JWT signing/verification key secret definitions (`@molecule/api-jwt-jsonwebtoken`).
pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many([
        Definition::required(
            "JWT_PRIVATE_KEY",
            "JWT signing key (RSA private) — RSA private key (PEM) for signing JWTs. Required when NODE_ENV=production (fails fast if unset); in development, @molecule/api-jwt self-generates key files on first boot. Auto-generated at scaffold — no manual setup needed.",
        ),
        Definition::required(
            "JWT_PUBLIC_KEY",
            "JWT verification key (RSA public) — RSA public key (PEM) matching JWT_PRIVATE_KEY. Auto-generated at scaffold — no manual setup needed.",
        ),
    ]);
}

pub struct RsaKeyPair {
    private: Zeroizing<String>,
    public: String,
}

impl RsaKeyPair {
    pub fn generate() -> Result<Self, JwtError> {
        let key = RsaPrivateKey::new(&mut OsRng, MIN_RSA_BITS).map_err(|_| JwtError::InvalidKey)?;
        Ok(Self {
            private: key
                .to_pkcs8_pem(LineEnding::LF)
                .map_err(|_| JwtError::InvalidKey)?,
            public: key
                .to_public_key()
                .to_public_key_pem(LineEnding::LF)
                .map_err(|_| JwtError::InvalidKey)?,
        })
    }

    pub fn private_pem(&self) -> &str {
        self.private.as_str()
    }

    pub fn public_pem(&self) -> &str {
        &self.public
    }

    /// Install a fresh key pair in the selected directory without replacing an existing key.
    pub fn write_to(&self, directory: &Path) -> io::Result<()> {
        let mut options = fs::DirBuilder::new();
        options.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            options.mode(0o700);
        }
        options.create(directory)?;
        let private_path = directory.join(PRIVATE_PEM);
        let public_path = directory.join(PUBLIC_PEM);
        let private = staged_key(directory, self.private_pem())?;
        let public = staged_key(directory, self.public_pem())?;
        public
            .persist_noclobber(&public_path)
            .map_err(|error| error.error)?;
        if let Err(error) = private.persist_noclobber(private_path) {
            fs::remove_file(public_path)?;
            return Err(error.error);
        }
        Ok(())
    }

    /// Write a key pair into `directory`, overwriting existing PEM files and setting `0o600` on
    /// the private key and `0o644` on the public key (matching `@molecule/api-jwt` `writeKeys`).
    pub fn write_to_overwriting(&self, directory: &Path) -> io::Result<()> {
        fs::create_dir_all(directory)?;
        let private_path = directory.join(PRIVATE_PEM);
        let public_path = directory.join(PUBLIC_PEM);
        let private = staged_key(directory, self.private_pem())?;
        let public = staged_key(directory, self.public_pem())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            private
                .as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))?;
            public
                .as_file()
                .set_permissions(fs::Permissions::from_mode(0o644))?;
        }
        private
            .persist(&private_path)
            .map_err(|error| error.error)?;
        public.persist(&public_path).map_err(|error| error.error)?;
        Ok(())
    }
}

fn staged_key(directory: &Path, pem: &str) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(directory)?;
    file.write_all(pem.as_bytes())?;
    file.as_file().sync_all()?;
    Ok(file)
}

pub(crate) fn configured_signer(
    root: &Path,
    profile: &str,
    algorithm: Algorithm,
    configured_public: Option<&str>,
    elliptic_curves: bool,
) -> Result<JsonWebToken, JwtError> {
    let mut profile_path = Path::new(profile).components();
    if !matches!(profile_path.next(), Some(Component::Normal(name)) if name == profile)
        || profile_path.next().is_some()
    {
        return Err(JwtError::InvalidKey);
    }
    let directory = root.join(profile);
    let private = read_pem(&directory.join(PRIVATE_PEM))
        .map_err(|_| JwtError::InvalidKey)?
        .ok_or(JwtError::InvalidKey)?;
    let public = if configured_public.is_none() {
        read_pem(&directory.join(PUBLIC_PEM)).map_err(|_| JwtError::InvalidKey)?
    } else {
        None
    };
    JsonWebToken::configured_pem(
        algorithm,
        private.as_str(),
        configured_public.or_else(|| public.as_ref().map(|key| key.as_str())),
        elliptic_curves,
    )
}

fn read_pem(path: &Path) -> io::Result<Option<Zeroizing<String>>> {
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_KEY_BYTES as u64 => {}
        Ok(_) => return Err(io::ErrorKind::InvalidData.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    }
    let mut contents = Zeroizing::new(String::new());
    fs::File::open(path)?
        .take(MAX_KEY_BYTES as u64 + 1)
        .read_to_string(&mut contents)?;
    if contents.len() > MAX_KEY_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(contents))
}

pub(crate) fn unescape_pem(pem: &str) -> Option<Zeroizing<String>> {
    (pem.contains("\\n") && !pem.contains('\n')).then(|| Zeroizing::new(pem.replace("\\n", "\n")))
}

const OID_EC_PUBLIC_KEY: &[u8] = &[0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01];
const OID_P256: &[u8] = &[0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07];
const OID_P384: &[u8] = &[0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x22];
const OID_P521: &[u8] = &[0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x23];

fn ec_curve_oid(algorithm: Algorithm) -> Option<&'static [u8]> {
    match algorithm {
        Algorithm::ES256 => Some(OID_P256),
        Algorithm::ES384 => Some(OID_P384),
        Algorithm::ES512 => Some(OID_P521),
        _ => None,
    }
}

fn decode_pem_der(pem: &str, expected_label: &str) -> Option<Vec<u8>> {
    let begin = format!("-----BEGIN {expected_label}-----");
    let end = format!("-----END {expected_label}-----");
    let trimmed = pem.trim();
    let rest = trimmed.strip_prefix(&begin)?;
    let body = rest.strip_suffix(&end)?;
    let compact: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    BASE64_STANDARD.decode(compact).ok()
}

/// Verify that a SubjectPublicKeyInfo EC public key PEM uses the exact curve for `algorithm`.
pub(crate) fn validate_ec_spki_curve(pem: &str, algorithm: Algorithm) -> Result<(), JwtError> {
    let curve_oid = ec_curve_oid(algorithm).ok_or(JwtError::UnsupportedAlgorithm)?;
    let der = decode_pem_der(pem, "PUBLIC KEY").ok_or(JwtError::InvalidKey)?;
    // Parse outer SEQUENCE -> AlgorithmIdentifier SEQUENCE and check both OIDs.
    let inner = parse_der_tlv(&der, 0x30).ok_or(JwtError::InvalidKey)?.0;
    let alg_id = parse_der_tlv(inner, 0x30).ok_or(JwtError::InvalidKey)?.0;
    let mut expected = Vec::with_capacity(OID_EC_PUBLIC_KEY.len() + curve_oid.len());
    expected.extend_from_slice(OID_EC_PUBLIC_KEY);
    expected.extend_from_slice(curve_oid);
    if alg_id != expected.as_slice() {
        return Err(JwtError::InvalidKey);
    }
    Ok(())
}

/// Wrap a SEC1 EC private-key PEM into PKCS#8 private-key PEM format
/// so `jsonwebtoken` accepts SEC1 EC private keys for `ES256` and `ES384`.
pub(crate) fn sec1_to_pkcs8_ec_pem(pem: &str, algorithm: Algorithm) -> Option<Zeroizing<String>> {
    let curve_oid = ec_curve_oid(algorithm)?;
    let sec1_der = decode_pem_der(pem, "EC PRIVATE KEY")?;
    let mut alg_id_body = Vec::with_capacity(OID_EC_PUBLIC_KEY.len() + curve_oid.len());
    alg_id_body.extend_from_slice(OID_EC_PUBLIC_KEY);
    alg_id_body.extend_from_slice(curve_oid);
    let alg_id = der_tlv(0x30, &alg_id_body);
    let version = &[0x02, 0x01, 0x00];
    let private_octet = der_tlv(0x04, &sec1_der);
    let mut pkcs8_body = Vec::with_capacity(version.len() + alg_id.len() + private_octet.len());
    pkcs8_body.extend_from_slice(version);
    pkcs8_body.extend_from_slice(&alg_id);
    pkcs8_body.extend_from_slice(&private_octet);
    let pkcs8 = der_tlv(0x30, &pkcs8_body);
    let encoded = BASE64_STANDARD.encode(&pkcs8);
    let delim = "-----";
    let mut out = format!("{delim}BEGIN PRIVATE KEY{delim}\n");
    for chunk in encoded.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(chunk).ok()?);
        out.push('\n');
    }
    out.push_str(&format!("{delim}END PRIVATE KEY{delim}\n"));
    Some(Zeroizing::new(out))
}

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let len = body.len();
    let mut out = Vec::with_capacity(len + 6);
    out.push(tag);
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xFF {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push((len & 0xFF) as u8);
    }
    out.extend_from_slice(body);
    out
}

fn parse_der_tlv(input: &[u8], expected_tag: u8) -> Option<(&[u8], &[u8])> {
    if input.len() < 2 || input[0] != expected_tag {
        return None;
    }
    let (len, header_len) = if input[1] < 0x80 {
        (usize::from(input[1]), 2)
    } else {
        let count = usize::from(input[1] & 0x7F);
        if count == 0 || count > 4 || input.len() < 2 + count {
            return None;
        }
        let mut len = 0usize;
        for &byte in &input[2..2 + count] {
            len = (len << 8) | usize::from(byte);
        }
        (len, 2 + count)
    };
    let end = header_len.checked_add(len)?;
    if end > input.len() {
        return None;
    }
    Some((&input[header_len..end], &input[end..]))
}
