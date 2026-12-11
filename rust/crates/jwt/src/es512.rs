//! Compact JOSE signing with the P-521 curve and fixed-length ES512 signatures.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use molecule_api::jwt::{
    Algorithm, Claims, Header, JwtError, UnverifiedToken, VerifiedToken, VerifyOptions,
};
use p521::{
    PublicKey, SecretKey,
    ecdsa::{
        Signature, SigningKey, VerifyingKey,
        signature::{Signer, Verifier},
    },
    elliptic_curve::sec1::ToEncodedPoint,
    pkcs8::{DecodePrivateKey, DecodePublicKey},
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use zeroize::Zeroizing;

use super::{keys, validate_token_times, validate_verify_options, verify_expected_claims};

pub(super) struct Es512 {
    signer: Option<SigningKey>,
    verifier: VerifyingKey,
}

impl Es512 {
    pub(super) fn from_pem(private: Option<&str>, public: Option<&str>) -> Result<Self, JwtError> {
        let signer = private.map(signing_key).transpose()?;
        let verifier = match public {
            Some(public_pem) => {
                let normalized = keys::unescape_pem(public_pem);
                let public_pem = normalized.as_ref().map_or(public_pem, |pem| pem.as_str());
                let public =
                    PublicKey::from_public_key_pem(public_pem).map_err(|_| JwtError::InvalidKey)?;
                let point = public.to_encoded_point(false);
                let verifier =
                    VerifyingKey::from_encoded_point(&point).map_err(|_| JwtError::InvalidKey)?;
                if signer.as_ref().is_some_and(|signer| {
                    VerifyingKey::from(signer).to_encoded_point(false) != point
                }) {
                    return Err(JwtError::InvalidKey);
                }
                verifier
            }
            None => {
                let signer = signer.as_ref().ok_or(JwtError::InvalidKey)?;
                VerifyingKey::from(signer)
            }
        };
        Ok(Self { signer, verifier })
    }

    pub(super) fn sign(&self, header: &Header, claims: &Claims) -> Result<String, JwtError> {
        let signer = self.signer.as_ref().ok_or(JwtError::InvalidKey)?;
        let header = serde_json::to_vec(header).map_err(|_| JwtError::InvalidClaims)?;
        let claims = serde_json::to_vec(claims).map_err(|_| JwtError::InvalidClaims)?;
        let signed = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header),
            URL_SAFE_NO_PAD.encode(claims)
        );
        let signature: Signature = signer
            .try_sign(signed.as_bytes())
            .map_err(|_| JwtError::InvalidKey)?;
        Ok(format!(
            "{signed}.{}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes())
        ))
    }

    pub(super) fn verify(
        &self,
        token: &str,
        options: &VerifyOptions,
    ) -> Result<VerifiedToken, JwtError> {
        validate_verify_options(options)?;
        let token = CompactToken::parse(token, false)?;
        let header = token.header()?;
        if header.algorithm != Algorithm::ES512
            || ["crit", "enc", "zip"]
                .iter()
                .any(|field| header.extra.contains_key(*field))
        {
            return Err(JwtError::InvalidToken);
        }
        let signature = URL_SAFE_NO_PAD
            .decode(token.signature)
            .map_err(|_| JwtError::InvalidToken)?;
        let signature = Signature::from_slice(&signature).map_err(|_| JwtError::InvalidToken)?;
        self.verifier
            .verify(token.signed.as_bytes(), &signature)
            .map_err(|_| JwtError::InvalidToken)?;
        let claims = decode_piece(token.claims)?;
        validate_token_times(&claims, options)?;
        verify_expected_claims(&claims, options)?;
        Ok(VerifiedToken { header, claims })
    }
}

fn signing_key(pem: &str) -> Result<SigningKey, JwtError> {
    let normalized = keys::unescape_pem(pem);
    let pem = normalized.as_ref().map_or(pem, |pem| pem.as_str());
    let secret = SecretKey::from_pkcs8_pem(pem)
        .or_else(|_| SecretKey::from_sec1_pem(pem).map_err(|_| p521::pkcs8::Error::KeyMalformed))
        .map_err(|_| JwtError::InvalidKey)?;
    let bytes = Zeroizing::new(secret.to_bytes());
    SigningKey::from_bytes(&bytes).map_err(|_| JwtError::InvalidKey)
}

pub(super) fn decode_unverified(token: &str) -> Result<UnverifiedToken, JwtError> {
    let token = CompactToken::parse(token, true)?;
    let header = token.header()?;
    let claims = decode_piece(token.claims)?;
    Ok(UnverifiedToken { header, claims })
}

pub(super) fn decode_unverified_raw(
    token: &str,
) -> Result<(Map<String, Value>, Claims, String), JwtError> {
    let token = CompactToken::parse(token, true)?;
    let header = decode_piece(token.header)?;
    let claims = decode_piece(token.claims)?;
    Ok((header, claims, token.signature.to_owned()))
}

pub(super) struct CompactToken<'a> {
    pub(super) signed: &'a str,
    pub(super) header: &'a str,
    pub(super) claims: &'a str,
    pub(super) signature: &'a str,
}

impl<'a> CompactToken<'a> {
    pub(super) fn parse(token: &'a str, allow_empty_signature: bool) -> Result<Self, JwtError> {
        let (signed, signature) = token.rsplit_once('.').ok_or(JwtError::InvalidToken)?;
        let (header, claims) = signed.split_once('.').ok_or(JwtError::InvalidToken)?;
        if header.is_empty()
            || claims.is_empty()
            || claims.contains('.')
            || (!allow_empty_signature && signature.is_empty())
        {
            return Err(JwtError::InvalidToken);
        }
        Ok(Self {
            signed,
            header,
            claims,
            signature,
        })
    }

    pub(super) fn header(&self) -> Result<Header, JwtError> {
        decode_piece(self.header)
    }

    pub(super) fn claims(&self) -> Result<Claims, JwtError> {
        decode_piece(self.claims)
    }
}

fn decode_piece<T: DeserializeOwned>(piece: &str) -> Result<T, JwtError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(piece)
        .map_err(|_| JwtError::InvalidToken)?;
    serde_json::from_slice(&bytes).map_err(|_| JwtError::InvalidToken)
}
