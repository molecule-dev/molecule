//! Programmatic account provisioning, password checking, and session issuance on [`Auth`].

use std::fmt;

use molecule_api::database::ErrorKind;
use molecule_api::password::PasswordError;
use serde::Serialize;
use uuid::Uuid;

use crate::routes::{Auth, AuthenticatedSession, device_name, is_valid_username, normalized_email};
use crate::store::{ProfileInput, User};

/// Safe user profile fields for programmatic provisioning (server-only callers).
#[derive(Clone, Debug, Default)]
pub struct ProvisionUserInput {
    pub username: Option<String>,
    pub email: Option<String>,
    pub name: Option<String>,
    /// Optional plaintext password; omit for content-only / service accounts that cannot log in.
    pub password: Option<String>,
}

/// Reason a [`Auth::provision_user`] call could not complete.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProvisionUserFailureReason {
    IdentityRequired,
    InvalidUsername,
    InvalidEmail,
    InvalidPassword,
    Conflict,
    LookupFailed,
    CredentialsFailed,
    UserNotCreated,
}

/// Sanitized user summary returned by [`Auth::provision_user`].
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionedUser {
    pub id: Uuid,
    pub username: Option<String>,
    pub email: Option<String>,
    pub name: Option<String>,
}

impl From<User> for ProvisionedUser {
    fn from(user: User) -> Self {
        Self {
            id: user.id,
            username: user.username,
            email: user.email,
            name: user.name,
        }
    }
}

/// Outcome of [`Auth::provision_user`].
#[derive(Clone, Debug)]
pub enum ProvisionUserResult {
    Created {
        id: Uuid,
        props: ProvisionedUser,
        has_password: bool,
    },
    Existing {
        id: Uuid,
        props: ProvisionedUser,
        has_password: bool,
    },
    Failed {
        reason: ProvisionUserFailureReason,
        error_key: &'static str,
        error: String,
    },
}

/// Error returned when [`Auth::issue_session`] cannot create a device or sign a session token.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IssueSessionError {
    DeviceFailed,
    SigningFailed,
}

impl fmt::Display for IssueSessionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DeviceFailed => formatter.write_str("could not create or update session device"),
            Self::SigningFailed => formatter.write_str("could not sign session token"),
        }
    }
}

impl std::error::Error for IssueSessionError {}

impl Auth {
    /// Idempotently provision a user row and same-id `usersSecrets` row without creating a session.
    ///
    /// Never overwrites an existing account's credentials. Omit `password` for a passwordless
    /// author/service account.
    pub async fn provision_user(&self, input: ProvisionUserInput) -> ProvisionUserResult {
        if let Some(password) = input.password.as_deref() {
            match password.encode_utf16().count() {
                0..8 => {
                    return ProvisionUserResult::Failed {
                        reason: ProvisionUserFailureReason::InvalidPassword,
                        error_key: "user.error.passwordTooShort",
                        error: "Password must be at least 8 characters.".to_owned(),
                    };
                }
                1025.. => {
                    return ProvisionUserResult::Failed {
                        reason: ProvisionUserFailureReason::InvalidPassword,
                        error_key: "user.error.passwordTooLong",
                        error: "Password must be at most 1024 characters.".to_owned(),
                    };
                }
                _ => {}
            }
        }

        let username = input
            .username
            .map(|raw| raw.trim().chars().take(255).collect::<String>())
            .filter(|value| !value.is_empty());
        if let Some(name) = username.as_deref()
            && !is_valid_username(name)
        {
            return ProvisionUserResult::Failed {
                reason: ProvisionUserFailureReason::InvalidUsername,
                error_key: "user.error.usernameInvalid",
                error: "Username may use only letters, numbers, dots, hyphens and underscores."
                    .to_owned(),
            };
        }

        let email = match input.email {
            None => None,
            Some(raw) if raw.trim().is_empty() => None,
            Some(raw) => match normalized_email(&raw) {
                Some(valid) => Some(valid),
                None => {
                    return ProvisionUserResult::Failed {
                        reason: ProvisionUserFailureReason::InvalidEmail,
                        error_key: "user.error.emailInvalid",
                        error: "Invalid email address.".to_owned(),
                    };
                }
            },
        };

        if username.is_none() && email.is_none() {
            return ProvisionUserResult::Failed {
                reason: ProvisionUserFailureReason::IdentityRequired,
                error_key: "user.error.identityRequired",
                error: "Provisioning needs a username or an email to identify the account."
                    .to_owned(),
            };
        }

        let by_username = if let Some(name) = username.as_deref() {
            match self.store().lookup(Some(name), None).await {
                Ok(found) => found,
                Err(_) => {
                    return ProvisionUserResult::Failed {
                        reason: ProvisionUserFailureReason::LookupFailed,
                        error_key: "user.error.failedToReadUser",
                        error: "Failed to read user.".to_owned(),
                    };
                }
            }
        } else {
            None
        };
        let by_email = if let Some(addr) = email.as_deref() {
            match self.store().lookup(None, Some(addr)).await {
                Ok(found) => found,
                Err(_) => {
                    return ProvisionUserResult::Failed {
                        reason: ProvisionUserFailureReason::LookupFailed,
                        error_key: "user.error.failedToReadUser",
                        error: "Failed to read user.".to_owned(),
                    };
                }
            }
        } else {
            None
        };

        if let (Some(left), Some(right)) = (&by_username, &by_email)
            && left.user.id != right.user.id
        {
            return ProvisionUserResult::Failed {
                reason: ProvisionUserFailureReason::Conflict,
                error_key: "user.error.usernameEmailConflict",
                error: "The username and the email belong to two different existing accounts."
                    .to_owned(),
            };
        }

        if let Some(existing) = by_username.or(by_email) {
            return ProvisionUserResult::Existing {
                id: existing.user.id,
                has_password: !existing.password_hash.is_empty(),
                props: ProvisionedUser::from(existing.user),
            };
        }

        let password_hash = match input.password {
            None => String::new(),
            Some(password) => match self.passwords().hash(password).await {
                Ok(hash) => hash,
                Err(PasswordError::TooLong) => {
                    return ProvisionUserResult::Failed {
                        reason: ProvisionUserFailureReason::InvalidPassword,
                        error_key: "user.error.passwordTooLong",
                        error: "Password must be at most 72 UTF-8 bytes.".to_owned(),
                    };
                }
                Err(_) => {
                    return ProvisionUserResult::Failed {
                        reason: ProvisionUserFailureReason::CredentialsFailed,
                        error_key: "user.error.failedToHashPassword",
                        error: "Could not hash the password.".to_owned(),
                    };
                }
            },
        };

        let profile = ProfileInput {
            username: username.clone(),
            email: email.clone(),
            name: input
                .name
                .map(|name| name.chars().take(255).collect::<String>()),
        };

        match self.store().provision(profile, &password_hash).await {
            Ok(user) => ProvisionUserResult::Created {
                id: user.id,
                has_password: !password_hash.is_empty(),
                props: ProvisionedUser::from(user),
            },
            Err(error) if error.kind() == ErrorKind::UniqueViolation => {
                if let Ok(Some(raced)) = self
                    .store()
                    .lookup(username.as_deref(), email.as_deref())
                    .await
                {
                    return ProvisionUserResult::Existing {
                        id: raced.user.id,
                        has_password: !raced.password_hash.is_empty(),
                        props: ProvisionedUser::from(raced.user),
                    };
                }
                ProvisionUserResult::Failed {
                    reason: ProvisionUserFailureReason::UserNotCreated,
                    error_key: "user.error.failedToCreateUser",
                    error: "Failed to create user.".to_owned(),
                }
            }
            Err(_) => ProvisionUserResult::Failed {
                reason: ProvisionUserFailureReason::UserNotCreated,
                error_key: "user.error.failedToCreateUser",
                error: "Failed to create user.".to_owned(),
            },
        }
    }

    /// Timing-equalized verification of whether `password` matches the account's current password.
    pub async fn check_password(&self, user_id: Uuid, password: &str) -> bool {
        if password.is_empty() {
            return false;
        }
        let stored = self
            .store()
            .find(user_id)
            .await
            .ok()
            .flatten()
            .filter(|user| user.has_secrets_row && !user.password_hash.is_empty())
            .map(|user| user.password_hash);
        self.passwords()
            .verify(password.to_owned(), stored.as_deref())
            .await
            .unwrap_or(false)
    }

    /// Issue a device-backed session token for a user authenticated by an external/custom flow.
    pub async fn issue_session(
        &self,
        user_id: Uuid,
        name: Option<&str>,
    ) -> Result<(AuthenticatedSession, String), IssueSessionError> {
        use crate::DeviceService as _;
        let label = device_name(name.map(str::to_owned));
        let device_id = self
            .store()
            .create_or_update(user_id, &label)
            .await
            .map_err(|_| IssueSessionError::DeviceFailed)?;
        let (_, token) = self
            .sessions()
            .issue(user_id, device_id)
            .await
            .map_err(|_| IssueSessionError::SigningFailed)?;
        Ok((AuthenticatedSession { user_id, device_id }, token))
    }
}
