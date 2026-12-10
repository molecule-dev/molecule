use std::{
    fs::{self, File},
    io::{self, Write},
    num::NonZeroU64,
    path::{Path, PathBuf},
    sync::Mutex,
};

use molecule_api::logger::Level;

use crate::{Destination, append_log};

/// Append complete records to a file and keep a bounded set of numbered archives.
///
/// Rotation occurs before the first write after the active file reaches its size
/// threshold. A single large record stays intact. Share the destination between
/// all loggers writing to the configured file.
pub struct WinstonFile {
    path: PathBuf,
    max_bytes: NonZeroU64,
    max_files: usize,
    state: Mutex<State>,
}

struct State {
    active: Option<File>,
    // The next destination suffix during a rotation. Zero means no pending move.
    next_archive: usize,
}

impl WinstonFile {
    /// Create a tailable file destination. `max_files` includes the active log.
    pub fn tailable(
        path: impl Into<PathBuf>,
        max_bytes: NonZeroU64,
        max_files: usize,
    ) -> io::Result<Self> {
        let path = path.into();
        if path.file_stem().is_none() || !(2..=1000).contains(&max_files) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "log rotation requires a file path and a retention count from 2 to 1000",
            ));
        }
        Ok(Self {
            path,
            max_bytes,
            max_files,
            state: Mutex::new(State {
                active: None,
                next_archive: 0,
            }),
        })
    }

    fn archive(&self, number: usize) -> PathBuf {
        if number == 0 {
            return self.path.clone();
        }
        let mut name = self.path.file_stem().unwrap_or_default().to_os_string();
        name.push(number.to_string());
        if let Some(extension) = self.path.extension() {
            name.push(".");
            name.push(extension);
        }
        self.path.with_file_name(name)
    }

    fn prepare(&self, state: &mut State) -> io::Result<()> {
        if state.next_archive == 0 {
            if state.active.is_none() {
                regular_or_missing(&self.path)?;
                state.active = Some(append_log(&self.path)?);
            }
            let active = state.active.as_ref().expect("active log was opened");
            if active.metadata()?.len() < self.max_bytes.get() {
                return Ok(());
            }
            state.active.take();
            state.next_archive = self.max_files - 1;
        }
        while state.next_archive != 0 {
            let from = self.archive(state.next_archive - 1);
            let to = self.archive(state.next_archive);
            if regular_or_missing(&from)? {
                regular_or_missing(&to)?;
                fs::rename(from, to)?;
            }
            state.next_archive -= 1;
        }
        regular_or_missing(&self.path)?;
        state.active = Some(append_log(&self.path)?);
        Ok(())
    }
}

impl Destination for WinstonFile {
    fn write_line(&self, _: Level, record: &str) -> io::Result<()> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("log destination unavailable"))?;
        self.prepare(&mut state)?;
        let active = state.active.as_mut().expect("active log was opened");
        writeln!(active, "{record}")?;
        active.flush()
    }
}

fn regular_or_missing(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(true),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "log rotation only supports regular files",
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}
