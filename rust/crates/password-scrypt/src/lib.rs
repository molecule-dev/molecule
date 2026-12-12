//! Fixed-profile scrypt hashing with support for existing bcrypt records.

use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::password::{PasswordError, PasswordProvider};
use scrypt::Params;
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

const PREFIX: &str = "$scrypt$32768$8$3$";
const SALT_BYTES: usize = 16;
const KEY_BYTES: usize = 32;
const MAX_PASSWORD_BYTES: usize = 4096;
const WORKERS: usize = 2;

/// Hash using the Molecule scrypt profile. Clones share the worker limit.
#[derive(Clone)]
pub struct Scrypt {
    workers: Arc<Semaphore>,
}

impl Default for Scrypt {
    fn default() -> Self {
        Self {
            workers: Arc::new(Semaphore::new(WORKERS)),
        }
    }
}

impl Scrypt {
    async fn run<T: Send + 'static>(
        &self,
        password: &str,
        work: impl FnOnce(&[u8]) -> Result<T, PasswordError> + Send + 'static,
    ) -> Result<T, PasswordError> {
        let permit = Arc::clone(&self.workers)
            .try_acquire_owned()
            .map_err(|_| PasswordError::Busy)?;
        let password = Zeroizing::new(password.as_bytes().to_owned());
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            work(&password)
        })
        .await
        .map_err(|_| PasswordError::WorkFailed)?
    }
}

#[async_trait]
impl PasswordProvider for Scrypt {
    async fn hash(&self, password: &str, _cost: Option<u32>) -> Result<String, PasswordError> {
        if password.len() > MAX_PASSWORD_BYTES {
            return Err(PasswordError::TooLong);
        }
        self.run(password, |password| {
            let mut salt = [0; SALT_BYTES];
            getrandom::fill(&mut salt).map_err(|_| PasswordError::WorkFailed)?;
            let key = derive_key(password, &salt)?;
            Ok(format!(
                "{PREFIX}{}${}",
                hex::encode(salt),
                hex::encode(key.as_slice())
            ))
        })
        .await
    }

    async fn compare(&self, password: &str, hash: &str) -> Result<bool, PasswordError> {
        if password.len() > MAX_PASSWORD_BYTES {
            return Ok(false);
        }
        if let Some((salt, key)) = parse_scrypt(hash) {
            return self
                .run(password, move |password| {
                    Ok(bool::from(derive_key(password, &salt)?.ct_eq(&key)))
                })
                .await;
        }
        if is_legacy_bcrypt(hash) {
            let hash = hash.to_owned();
            return self
                .run(password, move |password| {
                    Ok(bcrypt::verify(password, &hash).unwrap_or(false))
                })
                .await;
        }
        Ok(false)
    }
}

fn derive_key(
    password: &[u8],
    salt: &[u8; SALT_BYTES],
) -> Result<Zeroizing<[u8; KEY_BYTES]>, PasswordError> {
    let params = Params::new(15, 8, 3, KEY_BYTES).map_err(|_| PasswordError::WorkFailed)?;
    let mut key = Zeroizing::new([0; KEY_BYTES]);
    scrypt::scrypt(password, salt, &params, &mut *key).map_err(|_| PasswordError::WorkFailed)?;
    Ok(key)
}

fn parse_scrypt(hash: &str) -> Option<([u8; SALT_BYTES], [u8; KEY_BYTES])> {
    let (salt, key) = hash.strip_prefix(PREFIX)?.split_once('$')?;
    Some((decode_hex(salt)?, decode_hex(key)?))
}

fn decode_hex<const LENGTH: usize>(input: &str) -> Option<[u8; LENGTH]> {
    if input.len() != LENGTH * 2
        || !input
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let mut output = [0; LENGTH];
    hex::decode_to_slice(input, &mut output).ok()?;
    Some(output)
}

fn is_legacy_bcrypt(hash: &str) -> bool {
    let [
        b'$',
        b'2',
        b'a' | b'b' | b'y',
        b'$',
        first,
        second,
        b'$',
        value @ ..,
    ] = hash.as_bytes()
    else {
        return false;
    };
    matches!((first, second), (b'0', b'4'..=b'9') | (b'1', b'0'..=b'6'))
        && value.len() == 53
        && value
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'/'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use molecule_api::{bond::Registry, password::PASSWORD};

    // Node crypto.scryptSync with the same password, salt, and upstream scrypt parameters.
    const NODE_HASH: &str = concat!(
        "$scrypt$32768$8$3$000102030405060708090a0b0c0d0e0f$",
        "183ab35f70c92da18f25935c4ca8ab72a74d3c7a68e1e798d42c01be85fcad98",
    );

    #[tokio::test]
    async fn verifies_the_node_scrypt_vector_and_rejects_a_wrong_password() {
        let registry = Registry::default();
        registry.bond(PASSWORD, Arc::new(Scrypt::default()));
        let provider = registry.require(PASSWORD).unwrap();
        assert!(provider.compare("rust-test-雪🔐", NODE_HASH).await.unwrap());
        assert!(
            !provider
                .compare("rust-test-other", NODE_HASH)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn hashes_using_the_fixed_profile_and_fresh_salts() {
        let provider = Scrypt::default();
        let password = "雪".repeat(30);
        let first = provider.hash(&password, Some(4)).await.unwrap();
        let second = provider.hash(&password, None).await.unwrap();
        assert_ne!(
            parse_scrypt(&first).unwrap().0,
            parse_scrypt(&second).unwrap().0
        );
        assert!(provider.compare(&password, &second).await.unwrap());
    }

    #[tokio::test]
    async fn verifies_bounded_legacy_bcrypt_records_with_their_original_truncation() {
        let provider = Scrypt::default();
        let password = "x".repeat(72);
        let hash = bcrypt::hash(&password, 4).unwrap();
        for version in ["2a", "2b", "2y"] {
            let legacy = hash.replacen("2b", version, 1);
            assert!(
                provider
                    .compare(&format!("{password}suffix"), &legacy)
                    .await
                    .unwrap()
            );
            assert!(!provider.compare("rust-test-other", &legacy).await.unwrap());
        }
        for cost in ["03", "17"] {
            let outside_bounds = hash.replacen("$04$", &format!("${cost}$"), 1);
            assert!(!provider.compare(&password, &outside_bounds).await.unwrap());
        }
    }

    #[tokio::test]
    async fn rejects_invalid_formats_before_work_and_bounds_concurrent_hashes() {
        let provider = Scrypt::default();
        let _workers = provider.workers.acquire_many(WORKERS as u32).await.unwrap();
        for invalid in [
            NODE_HASH.replace("32768", "1048576"),
            NODE_HASH.to_uppercase(),
            format!("{NODE_HASH}$extra"),
        ] {
            assert!(
                !provider
                    .compare("rust-test-password", &invalid)
                    .await
                    .unwrap()
            );
        }
        assert_eq!(
            provider
                .hash(&"x".repeat(MAX_PASSWORD_BYTES + 1), None)
                .await,
            Err(PasswordError::TooLong)
        );
        assert_eq!(
            provider.clone().hash("rust-test-password", None).await,
            Err(PasswordError::Busy)
        );
        assert_eq!(
            provider.compare("rust-test-password", NODE_HASH).await,
            Err(PasswordError::Busy)
        );
    }
}
