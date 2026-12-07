//! Request destination selection for a host with multiple deployment members.

use std::{fmt, num::NonZeroU16, time::Duration};

use crate::bond::{Category, Registry};

pub const UPSTREAM_BALANCER: Category<dyn UpstreamBalancerProvider> =
    Category::new("upstream-balancer");

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct UpstreamAddress {
    pub host: String,
    pub port: NonZeroU16,
}

impl fmt::Display for UpstreamAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.host, self.port)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpstreamMember {
    pub address: UpstreamAddress,
    pub draining: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Policy {
    pub failure_cooldown: Duration,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            failure_cooldown: Duration::from_secs(10),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PickError {
    Empty,
    MissingProvider,
}

impl fmt::Display for PickError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Empty => "the upstream set is empty",
            Self::MissingProvider => "no upstream-balancer provider is bonded",
        })
    }
}

impl std::error::Error for PickError {}

pub trait UpstreamBalancerProvider: Send + Sync {
    fn name(&self) -> &str;
    fn pick<'a>(
        &self,
        public_host: &str,
        members: &'a [UpstreamMember],
    ) -> Result<&'a UpstreamMember, PickError>;
    fn pick_retry<'a>(
        &self,
        public_host: &str,
        avoid: &UpstreamAddress,
        members: &'a [UpstreamMember],
    ) -> Result<&'a UpstreamMember, PickError>;
    fn note_failure(&self, member: &UpstreamAddress);
    fn note_success(&self, member: &UpstreamAddress);
    fn is_suspect(&self, member: &UpstreamAddress) -> bool;
    fn mark_draining(&self, member: &UpstreamAddress);
    fn clear_draining(&self, member: &UpstreamAddress);
    fn is_draining(&self, member: &UpstreamMember) -> bool;
    fn reset(&self);
}

pub fn pick<'a>(
    registry: &Registry,
    public_host: &str,
    members: &'a [UpstreamMember],
) -> Result<&'a UpstreamMember, PickError> {
    registry
        .require(UPSTREAM_BALANCER)
        .map_err(|_| PickError::MissingProvider)?
        .pick(public_host, members)
}

pub fn pick_retry<'a>(
    registry: &Registry,
    public_host: &str,
    avoid: &UpstreamAddress,
    members: &'a [UpstreamMember],
) -> Result<&'a UpstreamMember, PickError> {
    registry
        .require(UPSTREAM_BALANCER)
        .map_err(|_| PickError::MissingProvider)?
        .pick_retry(public_host, avoid, members)
}
