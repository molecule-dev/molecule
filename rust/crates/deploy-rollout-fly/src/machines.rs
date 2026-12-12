use std::{collections::BTreeMap, sync::LazyLock};

use molecule_api::deploy_rollout::Instance;
use regex_lite::Regex;
use serde_json::Value;

/// Facts about one Fly Machine, including the version that binds a rollout.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Machine {
    pub instance: Instance,
    pub state: String,
    pub image_ref: Option<String>,
    pub version: Option<String>,
    pub grace_period_ms: u64,
}

/// A set of running Machines that share a build.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Target {
    pub ids: Vec<String>,
    pub image_ref: String,
    pub machine_versions: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TargetError {
    Empty,
    Stopped(String),
    InvalidId(String),
    MissingImage(String),
    MissingVersion(String),
    DuplicateId(String),
    MixedBuilds,
}

impl std::fmt::Display for TargetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => f.write_str("the app has no Machines"),
            Self::Stopped(id) => write!(f, "machine {id} is not started"),
            Self::InvalidId(id) => write!(f, "unexpected machine id from flyctl: {id:?}"),
            Self::MissingImage(id) => write!(f, "machine {id} has no readable image ref"),
            Self::MissingVersion(id) => write!(f, "machine {id} has no configuration version"),
            Self::DuplicateId(id) => write!(f, "flyctl listed machine {id} more than once"),
            Self::MixedBuilds => f.write_str("Machines are running MIXED builds"),
        }
    }
}

impl std::error::Error for TargetError {}

/// Parse Fly durations such as `500ms`, `1m0s`, and `1h30m`.
pub fn parse_fly_duration_ms(input: &Value) -> u64 {
    static FULL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(?:[0-9]+(?:ms|s|m|h))+$").expect("static duration regex"));
    static UNITS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"([0-9]+)(ms|s|m|h)").expect("static duration regex"));
    let Some(input) = input.as_str() else {
        return 0;
    };
    if input != input.trim() || !FULL.is_match(input) {
        return 0;
    }
    UNITS.captures_iter(input).fold(0, |total, part| {
        let scale = match &part[2] {
            "h" => 3_600_000,
            "m" => 60_000,
            "s" => 1_000,
            _ => 1,
        };
        let amount = part[1].parse::<u64>().unwrap_or(u64::MAX);
        total.saturating_add(amount.saturating_mul(scale))
    })
}

pub fn service_check_grace_ms(machine: &Value) -> u64 {
    array(&machine["config"]["services"])
        .flat_map(|service| array(&service["checks"]))
        .map(|check| parse_fly_duration_ms(&check["grace_period"]))
        .max()
        .unwrap_or_default()
}

fn array(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|part| !part.is_empty())
}

fn image_ref(value: &Value) -> Option<String> {
    if value.is_string() {
        return nonempty(value).map(str::to_owned);
    }
    let registry = nonempty(&value["registry"])?;
    let repository = nonempty(&value["repository"])?;
    if let Some(digest) = nonempty(&value["digest"]) {
        return Some(format!("{registry}/{repository}@{digest}"));
    }
    let tag = nonempty(&value["tag"])?;
    Some(format!("{registry}/{repository}:{tag}"))
}

/// Decode the order and image shapes returned by current and older flyctl.
pub fn parse_fly_machine_list(json: &[u8]) -> Result<Vec<Machine>, serde_json::Error> {
    let machines: Vec<Value> = serde_json::from_slice(json)?;
    Ok(machines
        .iter()
        .map(|machine| Machine {
            instance: Instance {
                id: machine["id"].as_str().unwrap_or_default().to_owned(),
                upstream_url: None,
            },
            state: machine["state"].as_str().unwrap_or_default().to_owned(),
            image_ref: image_ref(&machine["config"]["image"])
                .or_else(|| image_ref(&machine["image_ref"])),
            version: nonempty(&machine["instance_id"])
                .or_else(|| nonempty(&machine["version"]))
                .map(str::to_owned),
            grace_period_ms: service_check_grace_ms(machine),
        })
        .collect())
}

/// Verify a started, homogeneous target before an in-place rollout.
pub fn assert_homogeneous_fly_machines(machines: &[Machine]) -> Result<Target, TargetError> {
    if machines.is_empty() {
        return Err(TargetError::Empty);
    }
    if let Some(stopped) = machines.iter().find(|machine| machine.state != "started") {
        return Err(TargetError::Stopped(stopped.instance.id.clone()));
    }
    let mut ids = Vec::with_capacity(machines.len());
    let mut machine_versions = BTreeMap::new();
    let mut images = Vec::with_capacity(machines.len());
    for machine in machines {
        let id = &machine.instance.id;
        if !valid_id(id) {
            return Err(TargetError::InvalidId(id.clone()));
        }
        if machine_versions.contains_key(id) {
            return Err(TargetError::DuplicateId(id.clone()));
        }
        let image = machine
            .image_ref
            .as_deref()
            .filter(|image| !image.is_empty())
            .ok_or_else(|| TargetError::MissingImage(id.clone()))?;
        let version = machine
            .version
            .as_ref()
            .filter(|version| !version.is_empty())
            .ok_or_else(|| TargetError::MissingVersion(id.clone()))?;
        machine_versions.insert(id.clone(), version.clone());
        ids.push(id.clone());
        images.push(image);
    }
    let image_ref = images[0];
    if images.iter().any(|image| *image != image_ref) {
        return Err(TargetError::MixedBuilds);
    }
    Ok(Target {
        ids,
        image_ref: image_ref.to_owned(),
        machine_versions,
    })
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 14
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}
