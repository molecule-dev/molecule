use async_trait::async_trait;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use molecule_api::encryption::{
    ENCRYPTED_STREAM_FORMAT, EncryptionError, StreamEncryption, StreamError, StreamOptions,
    StreamReader, StreamWriter,
};
use ring::aead::{Aad, LessSafeKey, Nonce};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

use super::{Aes, NONCE_BYTES, TAG_BYTES, cipher, random};

pub const HEADER_BYTES: usize = 54;
pub const DEFAULT_CHUNK_BYTES: usize = 1024 * 1024;
pub const MIN_CHUNK_BYTES: usize = 4 * 1024;
pub const MAX_CHUNK_BYTES: usize = 16 * 1024 * 1024;
const MAGIC: &[u8; 8] = b"MOLAEAD2";
const KEY_ID_LABEL: &[u8] = b"mol-aead-chunked-v2/kid";
const SALT_START: usize = 14;
const KEY_ID_START: usize = 46;

fn key_id(key: &[u8]) -> Result<[u8; 8], StreamError> {
    let mut hmac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| StreamError::Internal)?;
    hmac.update(KEY_ID_LABEL);
    hmac.finalize().into_bytes()[..8]
        .try_into()
        .map_err(|_| StreamError::Internal)
}

struct StreamCipher {
    key: LessSafeKey,
    nonce_prefix: [u8; 8],
    aad: Vec<u8>,
    counter: u64,
}

impl StreamCipher {
    fn new(
        long_key: &[u8],
        header: &[u8; HEADER_BYTES],
        context: Option<&str>,
    ) -> Result<Self, StreamError> {
        let mut material = Zeroizing::new([0; 40]);
        Hkdf::<Sha256>::new(Some(&header[SALT_START..KEY_ID_START]), long_key)
            .expand(ENCRYPTED_STREAM_FORMAT.as_bytes(), material.as_mut())
            .map_err(|_| StreamError::Internal)?;
        let key = cipher(&material[..32]).map_err(|_| StreamError::Internal)?;
        let nonce_prefix = material[32..]
            .try_into()
            .map_err(|_| StreamError::Internal)?;
        let mut aad = header.to_vec();
        aad.extend_from_slice(context.unwrap_or_default().as_bytes());
        aad.extend_from_slice(&[0; 5]);
        Ok(Self {
            key,
            nonce_prefix,
            aad,
            counter: 0,
        })
    }

    fn next_record(&mut self, final_record: bool) -> Result<Nonce, StreamError> {
        let counter = u32::try_from(self.counter)
            .map_err(|_| StreamError::Overflow)?
            .to_be_bytes();
        self.counter += 1;
        let mut nonce = [0; NONCE_BYTES];
        nonce[..8].copy_from_slice(&self.nonce_prefix);
        nonce[8..].copy_from_slice(&counter);
        let length = self.aad.len();
        self.aad[length - 5..length - 1].copy_from_slice(&counter);
        self.aad[length - 1] = u8::from(final_record);
        Ok(Nonce::assume_unique_for_key(nonce))
    }
}

async fn read_chunk(input: &mut StreamReader<'_>, buffer: &mut [u8]) -> Result<usize, StreamError> {
    let mut offset = 0;
    while offset < buffer.len() {
        let read = input
            .read(&mut buffer[offset..])
            .await
            .map_err(|_| StreamError::Internal)?;
        if read == 0 {
            break;
        }
        offset += read;
    }
    Ok(offset)
}

#[async_trait]
impl StreamEncryption for Aes {
    async fn encrypt_stream(
        &self,
        input: &mut StreamReader<'_>,
        output: &mut StreamWriter<'_>,
        options: StreamOptions<'_>,
    ) -> Result<(), StreamError> {
        let chunk = options
            .chunk_bytes
            .or(self.stream_chunk_bytes)
            .unwrap_or(DEFAULT_CHUNK_BYTES);
        if !(MIN_CHUNK_BYTES..=MAX_CHUNK_BYTES).contains(&chunk) {
            return Err(StreamError::Internal);
        }
        let (version, key) = self.current_key().map_err(|_| StreamError::Internal)?;
        let mut header = [0; HEADER_BYTES];
        header[..8].copy_from_slice(MAGIC);
        header[8..10].copy_from_slice(&version.to_be_bytes());
        header[10..SALT_START].copy_from_slice(&(chunk as u32).to_be_bytes());
        let salt = random::<32>().map_err(|_| StreamError::Internal)?;
        header[SALT_START..KEY_ID_START].copy_from_slice(&salt);
        header[KEY_ID_START..].copy_from_slice(&key_id(key.as_ref())?);
        let mut cipher = StreamCipher::new(key.as_ref(), &header, options.context)?;
        output
            .write_all(&header)
            .await
            .map_err(|_| StreamError::Internal)?;
        let mut buffer = Zeroizing::new(vec![0; chunk]);
        loop {
            let length = read_chunk(input, &mut buffer).await?;
            let final_record = length != chunk;
            let nonce = cipher.next_record(final_record)?;
            let tag = cipher
                .key
                .seal_in_place_separate_tag(nonce, Aad::from(&cipher.aad), &mut buffer[..length])
                .map_err(|_| StreamError::Internal)?;
            output
                .write_all(&buffer[..length])
                .await
                .map_err(|_| StreamError::Internal)?;
            output
                .write_all(tag.as_ref())
                .await
                .map_err(|_| StreamError::Internal)?;
            if final_record {
                return output.flush().await.map_err(|_| StreamError::Internal);
            }
        }
    }

    async fn decrypt_stream(
        &self,
        input: &mut StreamReader<'_>,
        output: &mut StreamWriter<'_>,
        context: Option<&str>,
    ) -> Result<(), StreamError> {
        let mut header = [0; HEADER_BYTES];
        if read_chunk(input, &mut header).await? != HEADER_BYTES || &header[..8] != MAGIC {
            return Err(StreamError::BadHeader);
        }
        let version = u16::from_be_bytes(
            header[8..10]
                .try_into()
                .map_err(|_| StreamError::BadHeader)?,
        );
        let chunk = u32::from_be_bytes(
            header[10..SALT_START]
                .try_into()
                .map_err(|_| StreamError::BadHeader)?,
        ) as usize;
        if !(MIN_CHUNK_BYTES..=MAX_CHUNK_BYTES).contains(&chunk) {
            return Err(StreamError::BadHeader);
        }
        let key = self.key(version).map_err(|error| match error {
            EncryptionError::UnknownVersion(_) => StreamError::UnknownKeyVersion,
            _ => StreamError::Internal,
        })?;
        if !bool::from(key_id(key.as_ref())?.ct_eq(&header[KEY_ID_START..])) {
            return Err(StreamError::UnknownKey);
        }
        let mut cipher = StreamCipher::new(key.as_ref(), &header, context)?;
        let mut buffer = Zeroizing::new(vec![0; chunk + TAG_BYTES]);
        loop {
            let length = read_chunk(input, &mut buffer).await?;
            if length < TAG_BYTES {
                return Err(StreamError::Truncated);
            }
            let final_record = length != buffer.len();
            let nonce = cipher.next_record(final_record)?;
            let plaintext = cipher
                .key
                .open_in_place(nonce, Aad::from(&cipher.aad), &mut buffer[..length])
                .map_err(|_| StreamError::Auth)?;
            output
                .write_all(plaintext)
                .await
                .map_err(|_| StreamError::Internal)?;
            if final_record {
                return output.flush().await.map_err(|_| StreamError::Internal);
            }
        }
    }
}
