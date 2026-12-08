use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use molecule_api::secrets::SecretValue;
use openssl::{
    hash::MessageDigest,
    pkey::{Id, PKey},
    rsa::Padding,
    sign::Signer,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{Result, WalletError};

#[derive(Clone, Serialize, Deserialize)]
pub struct GoogleWalletClass {
    pub id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleWalletObject {
    pub id: String,
    pub class_id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

pub struct GoogleWalletServiceAccount {
    pub client_email: String,
    pub private_key: SecretValue,
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GoogleWalletPassType {
    #[default]
    EventTicket,
    Offer,
    Coupon,
    Loyalty,
    GiftCard,
    Flight,
    Transit,
    Generic,
}

impl GoogleWalletPassType {
    fn keys(self) -> (&'static str, &'static str) {
        match self {
            Self::EventTicket => ("eventTicketClasses", "eventTicketObjects"),
            Self::Offer | Self::Coupon => ("offerClasses", "offerObjects"),
            Self::Loyalty => ("loyaltyClasses", "loyaltyObjects"),
            Self::GiftCard => ("giftCardClasses", "giftCardObjects"),
            Self::Flight => ("flightClasses", "flightObjects"),
            Self::Transit => ("transitClasses", "transitObjects"),
            Self::Generic => ("genericClasses", "genericObjects"),
        }
    }
}

pub fn create_google_wallet_jwt(
    class: &GoogleWalletClass,
    object: &GoogleWalletObject,
    account: &GoogleWalletServiceAccount,
    origins: Option<&[String]>,
    pass_type: GoogleWalletPassType,
) -> Result<String> {
    if class.extra.contains_key("id")
        || object.extra.contains_key("id")
        || object.extra.contains_key("classId")
    {
        return Err(WalletError::InvalidPass);
    }
    let (class_key, object_key) = pass_type.keys();
    let header = json!({"alg": "RS256", "typ": "JWT"});
    let payload = json!({
        "iss": account.client_email,
        "aud": "google",
        "typ": "savetowallet",
        "iat": Utc::now().timestamp(),
        "origins": origins.map_or_else(|| json!(["https://wallet.google"]), |origins| json!(origins)),
        "payload": {
            (class_key): [class],
            (object_key): [object],
        },
    });
    let message = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(header.to_string()),
        URL_SAFE_NO_PAD.encode(payload.to_string())
    );
    let key = PKey::private_key_from_pem_passphrase(account.private_key.expose().as_bytes(), b"")
        .map_err(|_| WalletError::GoogleSigningFailed)?;
    if key.id() != Id::RSA {
        return Err(WalletError::GoogleSigningFailed);
    }
    let mut signer =
        Signer::new(MessageDigest::sha256(), &key).map_err(|_| WalletError::GoogleSigningFailed)?;
    signer
        .set_rsa_padding(Padding::PKCS1)
        .map_err(|_| WalletError::GoogleSigningFailed)?;
    let signature = signer
        .sign_oneshot_to_vec(message.as_bytes())
        .map_err(|_| WalletError::GoogleSigningFailed)?;
    Ok(format!("{message}.{}", URL_SAFE_NO_PAD.encode(signature)))
}
