//! AES-256-GCM field and streaming encryption compatible with the Molecule wire formats.

mod stream;

use std::sync::{RwLock, RwLockReadGuard};

use async_trait::async_trait;
use indexmap::IndexMap;
use molecule_api::encryption::{EncryptionError, EncryptionProvider, StreamEncryption};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

pub use stream::{DEFAULT_CHUNK_BYTES, HEADER_BYTES, MAX_CHUNK_BYTES, MIN_CHUNK_BYTES};

const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
type Key = Zeroizing<[u8; 32]>;

pub fn register_secrets(definitions: &Definitions) {
    definitions.register(Definition::required(
        "ENCRYPTION_KEY",
        "AES-256 encryption key — 64-character hex (256-bit) key for AES-GCM encryption. Auto-generated at scaffold — no manual setup needed.",
    ));
}

pub struct Config {
    pub key: SecretValue,
    pub version: u16,
    pub prior_keys: Vec<(u16, SecretValue)>,
    pub stream_chunk_bytes: Option<usize>,
}

impl Config {
    pub fn new(key: SecretValue) -> Self {
        Self {
            key,
            version: 1,
            prior_keys: Vec::new(),
            stream_chunk_bytes: None,
        }
    }
}

struct Keyring {
    current: u16,
    keys: IndexMap<u16, Key>,
}

pub struct Aes {
    keyring: RwLock<Keyring>,
    stream_chunk_bytes: Option<usize>,
    field_only: bool,
}

impl Aes {
    pub fn new(config: Config) -> Result<Self, EncryptionError> {
        let current = decode_key(&config.key)?;
        let mut keys = IndexMap::new();
        for (version, key) in config.prior_keys {
            if version == config.version || keys.contains_key(&version) {
                return Err(EncryptionError::DuplicateVersion);
            }
            keys.insert(version, decode_key(&key)?);
        }
        keys.insert(config.version, current);
        Ok(Self {
            keyring: RwLock::new(Keyring {
                current: config.version,
                keys,
            }),
            stream_chunk_bytes: config.stream_chunk_bytes,
            field_only: false,
        })
    }

    /// Build the Web Crypto bond with its field-only, lowercase ciphertext format.
    pub fn webcrypto(
        key: SecretValue,
        version: Option<u16>,
        prior_keys: Vec<(u16, SecretValue)>,
    ) -> Result<Self, EncryptionError> {
        let mut provider = Self::new(Config {
            key,
            version: version.unwrap_or(1),
            prior_keys,
            stream_chunk_bytes: None,
        })?;
        provider.field_only = true;
        Ok(provider)
    }

    pub fn from_environment() -> Result<Self, EncryptionError> {
        let key = std::env::var("ENCRYPTION_KEY").map_err(|_| EncryptionError::MissingKey)?;
        Self::new(Config::new(SecretValue::new(key)))
    }

    pub fn prune_key_versions(&self, keep: &[u16]) -> Result<Vec<u16>, EncryptionError> {
        let mut ring = self
            .keyring
            .write()
            .map_err(|_| EncryptionError::Internal)?;
        let current = ring.current;
        let mut removed = Vec::new();
        ring.keys.retain(|version, _| {
            let retain = *version == current || keep.contains(version);
            if !retain {
                removed.push(*version);
            }
            retain
        });
        Ok(removed)
    }

    fn read_keyring(&self) -> Result<RwLockReadGuard<'_, Keyring>, EncryptionError> {
        self.keyring.read().map_err(|_| EncryptionError::Internal)
    }

    fn current_key(&self) -> Result<(u16, Key), EncryptionError> {
        let ring = self.read_keyring()?;
        let version = ring.current;
        Ok((
            version,
            ring.keys
                .get(&version)
                .ok_or(EncryptionError::Internal)?
                .clone(),
        ))
    }

    fn key(&self, version: u16) -> Result<Key, EncryptionError> {
        self.read_keyring()?
            .keys
            .get(&version)
            .cloned()
            .ok_or(EncryptionError::UnknownVersion(version))
    }
}

fn decode_key(secret: &SecretValue) -> Result<Key, EncryptionError> {
    let mut key = Zeroizing::new([0; 32]);
    hex::decode_to_slice(secret.expose(), key.as_mut()).map_err(|_| EncryptionError::InvalidKey)?;
    Ok(key)
}

fn cipher(key: &[u8]) -> Result<LessSafeKey, EncryptionError> {
    UnboundKey::new(&AES_256_GCM, key)
        .map(LessSafeKey::new)
        .map_err(|_| EncryptionError::Internal)
}

fn random<const N: usize>() -> Result<[u8; N], EncryptionError> {
    let mut output = [0; N];
    SystemRandom::new()
        .fill(&mut output)
        .map_err(|_| EncryptionError::Internal)?;
    Ok(output)
}

#[async_trait]
impl EncryptionProvider for Aes {
    async fn encrypt(
        &self,
        plaintext: &str,
        context: Option<&str>,
    ) -> Result<String, EncryptionError> {
        let (version, key) = self.current_key()?;
        let iv = random::<NONCE_BYTES>()?;
        let mut ciphertext = plaintext.as_bytes().to_vec();
        let tag = cipher(key.as_ref())?
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key(iv),
                Aad::from(context.unwrap_or_default().as_bytes()),
                &mut ciphertext,
            )
            .map_err(|_| EncryptionError::Internal)?;
        Ok(format!(
            "v{version}:{}:{}:{}",
            hex::encode(iv),
            hex::encode(tag.as_ref()),
            hex::encode(ciphertext)
        ))
    }

    async fn decrypt(
        &self,
        ciphertext: &str,
        context: Option<&str>,
    ) -> Result<String, EncryptionError> {
        let parts = ciphertext.splitn(5, ':').collect::<Vec<_>>();
        let [version, iv, tag, body] = parts.as_slice() else {
            return Err(EncryptionError::InvalidCiphertext);
        };
        if self.field_only
            && (version.len() > 6
                || [iv, tag, body]
                    .into_iter()
                    .any(|part| part.bytes().any(|byte| byte.is_ascii_uppercase())))
        {
            return Err(EncryptionError::InvalidCiphertext);
        }
        let version = version
            .strip_prefix('v')
            .filter(|code| code.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|code| code.parse().ok())
            .ok_or(EncryptionError::InvalidCiphertext)?;
        let key = self.key(version)?;
        let mut nonce = [0; NONCE_BYTES];
        let mut auth = [0; TAG_BYTES];
        hex::decode_to_slice(iv, &mut nonce).map_err(|_| EncryptionError::InvalidCiphertext)?;
        hex::decode_to_slice(tag, &mut auth).map_err(|_| EncryptionError::InvalidCiphertext)?;
        let mut sealed =
            Zeroizing::new(hex::decode(body).map_err(|_| EncryptionError::InvalidCiphertext)?);
        sealed.extend_from_slice(&auth);
        let plaintext = cipher(key.as_ref())?
            .open_in_place(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(context.unwrap_or_default().as_bytes()),
                &mut sealed,
            )
            .map_err(|_| EncryptionError::Authentication)?;
        let plaintext = String::from_utf8_lossy(plaintext);
        if self.field_only {
            if let Some(text) = plaintext.strip_prefix('\u{feff}') {
                return Ok(text.to_owned());
            }
        }
        Ok(plaintext.into_owned())
    }

    async fn hash(&self, data: &str) -> Result<String, EncryptionError> {
        Ok(hex::encode(Sha256::digest(data.as_bytes())))
    }

    async fn verify(&self, data: &str, hash: &str) -> Result<bool, EncryptionError> {
        let computed = self.hash(data).await?;
        Ok(bool::from(computed.as_bytes().ct_eq(hash.as_bytes())))
    }

    async fn rotate_key(
        &self,
        old: &SecretValue,
        new: &SecretValue,
    ) -> Result<(), EncryptionError> {
        let new_key = decode_key(new)?;
        let old_key = decode_key(old).map_err(|_| EncryptionError::WrongOldKey)?;
        let mut ring = self
            .keyring
            .write()
            .map_err(|_| EncryptionError::Internal)?;
        let actual = ring
            .keys
            .get(&ring.current)
            .ok_or(EncryptionError::Internal)?;
        if !bool::from(actual.as_ref().ct_eq(old_key.as_ref())) {
            return Err(EncryptionError::WrongOldKey);
        }
        let version = ring
            .keys
            .keys()
            .max()
            .and_then(|v| v.checked_add(1))
            .ok_or(EncryptionError::VersionExhausted)?;
        ring.keys.insert(version, new_key);
        ring.current = version;
        Ok(())
    }

    fn stream(&self) -> Option<&dyn StreamEncryption> {
        (!self.field_only).then_some(self)
    }
}
