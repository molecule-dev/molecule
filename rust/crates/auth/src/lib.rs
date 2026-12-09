//! Password and device-backed sessions for the Molecule user resource.

mod api_key;
mod credentials;
mod device_query;
mod device_update;
mod resource;
mod routes;
mod session;
mod store;

pub use api_key::{ApiKey, ApiKeys, IssuedKey};
pub use resource::{
    ResourceUser, VerifiedResourceClaims, authenticate_resource, can_manage_resource,
};
pub use routes::{
    Auth, AuthConfig, AuthenticatedSession, AuthenticationError, PasswordResetEmail, StartupError,
};
pub use store::device_service::{DEVICE, DeviceRevocation, DeviceService, SubscribedDevice};
