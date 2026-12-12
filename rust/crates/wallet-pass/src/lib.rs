//! Issuer-owned Apple Wallet packages and Google Wallet save links.

mod apple;
mod google;
mod handlers;

pub use apple::{
    ApplePassAssets, ApplePassBarcode, ApplePassBarcodeFormat, ApplePassCertificates,
    ApplePassData, ApplePassField, ApplePassFieldValue, ApplePassStyle, ApplePassStyleFields,
    PKPASS_CONTENT_TYPE, create_apple_pass,
};
pub use google::{
    GoogleWalletClass, GoogleWalletObject, GoogleWalletPassType, GoogleWalletServiceAccount,
    create_google_wallet_jwt,
};
pub use handlers::{
    ApplePassHandler, ApplePassIssue, ApplePassResolver, GooglePassHandler, GooglePassIssue,
    GooglePassResolver, PassFileName,
};

#[derive(Debug, Clone, Copy, Eq, PartialEq, thiserror::Error)]
pub enum WalletError {
    #[error("invalid Wallet pass data")]
    InvalidPass,
    #[error("invalid Wallet pass asset")]
    InvalidAsset,
    #[error("invalid Apple Wallet signer certificate")]
    InvalidSignerCertificate,
    #[error("invalid Apple WWDR intermediate certificate")]
    InvalidIntermediateCertificate,
    #[error("invalid Apple Wallet signer private key")]
    InvalidSignerKey,
    #[error("Apple Wallet manifest signing failed")]
    AppleSigningFailed,
    #[error("invalid Google Wallet service-account private key")]
    GoogleSigningFailed,
    #[error("Wallet pass archive could not be created")]
    ArchiveFailed,
    #[error("invalid Wallet HTTP response configuration")]
    InvalidDelivery,
    #[error("Wallet pass could not be resolved")]
    ResolveFailed,
}

type Result<T> = std::result::Result<T, WalletError>;
