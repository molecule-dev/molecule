//! Explicit creation and storage of RSA signing material.

use std::{
    fs,
    io::{self, Read as _, Write as _},
    path::{Component, Path},
};

use molecule_api::jwt::{Algorithm, JwtError};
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
