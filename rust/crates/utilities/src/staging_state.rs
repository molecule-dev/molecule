//! Molecule's project-local staging inventory and non-colliding port allocation.

use std::collections::BTreeSet;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::num::NonZeroU16;
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};

use fs2::FileExt;
use indexmap::IndexMap;
use molecule_api::staging::Urls;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

/// States recorded by an environment driver.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Running,
    Stopped,
    Error,
    Creating,
    Destroying,
}

/// Allocated socket numbers. Port zero requests allocation from the OS and is excluded here.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Ports {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<NonZeroU16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<NonZeroU16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub db: Option<NonZeroU16>,
}

impl Ports {
    fn allocated(self) -> impl Iterator<Item = NonZeroU16> {
        [self.api, self.app, self.db].into_iter().flatten()
    }
}

/// One environment record stored in `.molecule/staging.json`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    pub slug: String,
    pub branch: String,
    pub driver: String,
    pub created_at: String,
    pub updated_at: String,
    pub urls: Urls,
    pub ports: Ports,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_meta: Option<Map<String, Value>>,
}

/// Versioned on-disk state. Environment insertion order survives a write and restart.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct State {
    version: u8,
    pub environments: IndexMap<String, Environment>,
}

impl State {
    pub fn version(&self) -> u8 {
        self.version
    }
}

impl Default for State {
    fn default() -> Self {
        Self {
            version: 1,
            environments: IndexMap::new(),
        }
    }
}

/// A state file error, invalid state version, or unavailable port selection.
#[derive(Debug)]
pub enum StateError {
    Io(io::Error),
    InvalidJson(serde_json::Error),
    UnsupportedVersion(u8),
    InsufficientPorts,
    PortConflict(NonZeroU16),
    EnvironmentExists,
}

impl From<io::Error> for StateError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<serde_json::Error> for StateError {
    fn from(error: serde_json::Error) -> Self {
        Self::InvalidJson(error)
    }
}

impl fmt::Display for StateError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => fmt::Display::fmt(error, formatter),
            Self::InvalidJson(error) => fmt::Display::fmt(error, formatter),
            Self::UnsupportedVersion(version) => {
                write!(formatter, "unsupported staging state version {version}")
            }
            Self::InsufficientPorts => {
                formatter.write_str("the staging range does not contain three free ports")
            }
            Self::PortConflict(port) => {
                write!(formatter, "staging port {port} is already assigned")
            }
            Self::EnvironmentExists => {
                formatter.write_str("a staging environment with this slug already exists")
            }
        }
    }
}

impl std::error::Error for StateError {}

/// Disk-backed inventory for one trusted project root.
pub struct Store {
    directory: PathBuf,
}

impl Store {
    pub fn new(project_root: impl AsRef<Path>) -> Self {
        Self {
            directory: project_root.as_ref().join(".molecule"),
        }
    }

    pub fn state_path(&self) -> PathBuf {
        self.directory.join("staging.json")
    }

    /// Load the current state, returning an empty inventory on the first run.
    pub fn load(&self) -> Result<State, StateError> {
        match fs::read(self.state_path()) {
            Ok(bytes) => {
                let state: State = serde_json::from_slice(&bytes)?;
                check_version(&state)?;
                Ok(state)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(State::default()),
            Err(error) => Err(error.into()),
        }
    }

    /// Atomically persist an explicit state snapshot.
    pub fn save(&self, state: &State) -> Result<(), StateError> {
        let _lock = self.lock()?;
        check_version(state)?;
        self.write(state)
    }

    /// Add or update a slug while protecting ports owned by other environments.
    pub fn add(&self, record: Environment) -> Result<(), StateError> {
        let _lock = self.lock()?;
        let mut state = self.load()?;
        let mut used = assigned(&state, Some(&record.slug));
        for port in record.ports.allocated() {
            if !used.insert(port) {
                return Err(StateError::PortConflict(port));
            }
        }
        state.environments.insert(record.slug.clone(), record);
        self.write(&state)
    }

    /// Remove one environment and free its ports.
    pub fn remove(&self, slug: &str) -> Result<(), StateError> {
        let _lock = self.lock()?;
        let mut state = self.load()?;
        state.environments.shift_remove(slug);
        self.write(&state)
    }

    pub fn get(&self, slug: &str) -> Result<Option<Environment>, StateError> {
        Ok(self.load()?.environments.shift_remove(slug))
    }

    pub fn list(&self) -> Result<Vec<Environment>, StateError> {
        Ok(self.load()?.environments.into_values().collect())
    }

    /// Find a candidate API, app, and DB port within the inclusive range.
    pub fn allocate_ports(&self, range: RangeInclusive<NonZeroU16>) -> Result<Ports, StateError> {
        allocate(range, &assigned(&self.load()?, None))
    }

    /// Lease ports and record a new environment under a single project lock.
    pub fn reserve(
        &self,
        mut record: Environment,
        range: RangeInclusive<NonZeroU16>,
    ) -> Result<Environment, StateError> {
        let _lock = self.lock()?;
        let mut state = self.load()?;
        if state.environments.contains_key(&record.slug) {
            return Err(StateError::EnvironmentExists);
        }
        record.ports = allocate(range, &assigned(&state, None))?;
        state
            .environments
            .insert(record.slug.clone(), record.clone());
        self.write(&state)?;
        Ok(record)
    }

    fn lock(&self) -> Result<File, StateError> {
        fs::create_dir_all(&self.directory)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.directory.join("staging.lock"))?;
        FileExt::lock_exclusive(&lock)?;
        Ok(lock)
    }

    fn write(&self, state: &State) -> Result<(), StateError> {
        let temp = self
            .directory
            .join(format!("staging.{}.tmp", Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        let result = (|| {
            serde_json::to_writer_pretty(&mut file, state)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, self.state_path())?;
            Ok(())
        })();
        if result.is_err() {
            let _cleanup = fs::remove_file(&temp);
        }
        result
    }
}

fn check_version(state: &State) -> Result<(), StateError> {
    if state.version == 1 {
        Ok(())
    } else {
        Err(StateError::UnsupportedVersion(state.version))
    }
}

fn assigned(state: &State, exclude: Option<&str>) -> BTreeSet<NonZeroU16> {
    state
        .environments
        .iter()
        .filter(|(slug, _)| Some(slug.as_str()) != exclude)
        .flat_map(|(_, record)| record.ports.allocated())
        .collect()
}

fn allocate(
    range: RangeInclusive<NonZeroU16>,
    used: &BTreeSet<NonZeroU16>,
) -> Result<Ports, StateError> {
    let mut available = (range.start().get()..=range.end().get())
        .filter_map(NonZeroU16::new)
        .filter(|port| !used.contains(port));
    let api = available.next().ok_or(StateError::InsufficientPorts)?;
    let app = available.next().ok_or(StateError::InsufficientPorts)?;
    let db = available.next().ok_or(StateError::InsufficientPorts)?;
    Ok(Ports {
        api: Some(api),
        app: Some(app),
        db: Some(db),
    })
}
