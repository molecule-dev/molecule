use aws_sdk_s3::{Client, error::ProvideErrorMetadata};
use chrono::{SecondsFormat, Utc};
use serde::Serialize;

use crate::{Result, S3Error};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum BucketVersioning {
    Enabled,
    Suspended,
    #[serde(rename = "off")]
    Off,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum RetentionMode {
    Governance,
    Compliance,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
pub struct ObjectLock {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<RetentionMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub days: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub years: Option<u32>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketProtection {
    pub versioning: BucketVersioning,
    pub object_lock: ObjectLock,
    pub checked_at: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ProtectionCheck {
    pub ok: bool,
    pub reasons: Vec<String>,
}

impl BucketProtection {
    pub fn meets(&self, mode: RetentionMode, min_days: u32) -> ProtectionCheck {
        let mut reasons = Vec::new();
        match self.versioning {
            BucketVersioning::Off => reasons.push("versioning is off, not Enabled".to_owned()),
            BucketVersioning::Suspended => {
                reasons.push("versioning is Suspended, not Enabled".to_owned())
            }
            BucketVersioning::Enabled => {}
        }
        if !self.object_lock.enabled {
            reasons.push("object lock is not enabled on the bucket".to_owned());
        } else if let Some(current) = self.object_lock.mode {
            if mode == RetentionMode::Compliance && current == RetentionMode::Governance {
                reasons.push(
                    "default retention mode is GOVERNANCE, COMPLIANCE is required".to_owned(),
                );
            }
            let days = u64::from(self.object_lock.days.unwrap_or_default())
                + 365 * u64::from(self.object_lock.years.unwrap_or_default());
            if days < u64::from(min_days) {
                reasons.push(format!(
                    "default retention is {days} days, at least {min_days} are required"
                ));
            }
        } else {
            reasons.push("the bucket has no default retention rule".to_owned());
        }
        ProtectionCheck {
            ok: reasons.is_empty(),
            reasons,
        }
    }
}

pub(crate) async fn describe(client: &Client, bucket: &str) -> Result<BucketProtection> {
    let response = client
        .get_bucket_versioning()
        .bucket(bucket)
        .send()
        .await
        .map_err(|_| S3Error::Unavailable)?;
    let versioning = match response.status().map(|status| status.as_str()) {
        Some("Enabled") => BucketVersioning::Enabled,
        Some("Suspended") => BucketVersioning::Suspended,
        _ => BucketVersioning::Off,
    };
    let configuration = match client
        .get_object_lock_configuration()
        .bucket(bucket)
        .send()
        .await
    {
        Ok(response) => response.object_lock_configuration,
        Err(error) => {
            let code = error
                .as_service_error()
                .and_then(ProvideErrorMetadata::code);
            let missing_rule = code == Some("ObjectLockConfigurationNotFoundError")
                || error
                    .raw_response()
                    .is_some_and(|reply| reply.status().as_u16() == 404)
                    && code != Some("NoSuchBucket");
            if !missing_rule {
                return Err(S3Error::Unavailable);
            }
            None
        }
    };
    let enabled = configuration
        .as_ref()
        .and_then(|config| config.object_lock_enabled())
        .is_some_and(|enabled| enabled.as_str() == "Enabled");
    let retention = configuration
        .as_ref()
        .and_then(|config| config.rule())
        .and_then(|rule| rule.default_retention());
    let mode = match retention
        .and_then(|rule| rule.mode())
        .map(|mode| mode.as_str())
    {
        Some("GOVERNANCE") => Some(RetentionMode::Governance),
        Some("COMPLIANCE") => Some(RetentionMode::Compliance),
        _ => None,
    };
    Ok(BucketProtection {
        versioning,
        object_lock: ObjectLock {
            enabled,
            mode,
            days: retention
                .and_then(|rule| rule.days())
                .and_then(|days| days.try_into().ok()),
            years: retention
                .and_then(|rule| rule.years())
                .and_then(|years| years.try_into().ok()),
        },
        checked_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    })
}
