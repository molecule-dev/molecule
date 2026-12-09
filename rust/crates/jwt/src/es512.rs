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
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Map, Value};
use zeroize::Zeroizing;

use super::{keys, require_names, require_text, validate_token_times};

pub(super) struct Es512 {
    signer: Option<SigningKey>,
    verifier: VerifyingKey,
}

impl Es512 {
    pub(super) fn from_pem(private: Option<&str>, public: &str) -> Result<Self, JwtError> {
        let normalized = keys::unescape_pem(public);
        let public = normalized.as_ref().map_or(public, |pem| pem.as_str());
        let public = PublicKey::from_public_key_pem(public).map_err(|_| JwtError::InvalidKey)?;
        let point = public.to_encoded_point(false);
        let verifier =
            VerifyingKey::from_encoded_point(&point).map_err(|_| JwtError::InvalidKey)?;
        let signer = private.map(signing_key).transpose()?;
        if signer
            .as_ref()
            .is_some_and(|signer| VerifyingKey::from(signer).to_encoded_point(false) != point)
        {
            return Err(JwtError::InvalidKey);
        }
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
        let token = CompactToken::parse(token)?;
        let header = token.es512_header()?;
        if ["crit", "enc", "zip"]
            .iter()
            .any(|field| header.extensions.contains_key(*field))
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
        Ok(VerifiedToken {
            header: header.fields,
            claims,
        })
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

fn verify_expected_claims(claims: &Claims, options: &VerifyOptions) -> Result<(), JwtError> {
    if let Some(expected) = options.audience.as_deref() {
        require_names(expected)?;
        let matches = match claims.get("aud") {
            Some(Value::String(actual)) => expected.contains(actual),
            Some(Value::Array(actual)) => actual
                .iter()
                .filter_map(Value::as_str)
                .any(|item| expected.iter().any(|expected| expected == item)),
            _ => false,
        };
        if !matches {
            return Err(JwtError::InvalidToken);
        }
    }
    if let Some(expected) = options.issuer.as_deref() {
        require_names(expected)?;
        if !claims
            .get("iss")
            .and_then(Value::as_str)
            .is_some_and(|actual| expected.iter().any(|expected| expected == actual))
        {
            return Err(JwtError::InvalidToken);
        }
    }
    if let Some(expected) = options.subject.as_deref() {
        require_text(expected)?;
        if claims.get("sub").and_then(Value::as_str) != Some(expected) {
            return Err(JwtError::InvalidToken);
        }
    }
    Ok(())
}

pub(super) fn decode_unverified(token: &str) -> Result<UnverifiedToken, JwtError> {
    let token = CompactToken::parse(token)?;
    Ok(UnverifiedToken {
        header: token.es512_header()?.fields,
        claims: decode_piece(token.claims)?,
    })
}

#[derive(Deserialize)]
struct CompactHeader {
    #[serde(flatten)]
    fields: Header,
    #[serde(flatten)]
    extensions: Map<String, Value>,
}

struct CompactToken<'a> {
    signed: &'a str,
    header: &'a str,
    claims: &'a str,
    signature: &'a str,
}

impl<'a> CompactToken<'a> {
    fn parse(token: &'a str) -> Result<Self, JwtError> {
        let (signed, signature) = token.rsplit_once('.').ok_or(JwtError::InvalidToken)?;
        let (header, claims) = signed.split_once('.').ok_or(JwtError::InvalidToken)?;
        if header.is_empty() || claims.is_empty() || claims.contains('.') || signature.is_empty() {
            return Err(JwtError::InvalidToken);
        }
        Ok(Self {
            signed,
            header,
            claims,
            signature,
        })
    }

    fn es512_header(&self) -> Result<CompactHeader, JwtError> {
        let header: CompactHeader = decode_piece(self.header)?;
        if header.fields.algorithm != Algorithm::ES512 {
            return Err(JwtError::InvalidToken);
        }
        Ok(header)
    }
}

fn decode_piece<T: DeserializeOwned>(piece: &str) -> Result<T, JwtError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(piece)
        .map_err(|_| JwtError::InvalidToken)?;
    serde_json::from_slice(&bytes).map_err(|_| JwtError::InvalidToken)
}
