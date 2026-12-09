//! Password and device-backed sessions for the Molecule user resource.

mod api_key;
mod credentials;
mod device_query;
mod device_update;
mod resource;
mod routes;
mod session;
mod store;

pub use api_key::{
    API_KEY_DEFAULT_PREFIX, API_KEY_MASKED_TAIL_LENGTH, API_KEY_PLAINTEXT_BYTES, ApiKey, ApiKeys,
    IssuedKey, constant_time_equal, generate_plaintext_token, hash_plaintext_token,
    mask_plaintext_token,
};
pub use resource::{
    ResourceUser, VerifiedResourceClaims, authenticate_resource, can_manage_resource,
};
pub use routes::{
    Auth, AuthConfig, AuthenticatedSession, AuthenticationError, PasswordResetEmail, StartupError,
};
pub use store::device_service::{DEVICE, DeviceRevocation, DeviceService, SubscribedDevice};
