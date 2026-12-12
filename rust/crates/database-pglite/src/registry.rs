//! Ref-counted in-process instance registry keyed by canonical PGlite data directory.

use std::{
    collections::HashMap,
    fs::File,
    future::Future,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use molecule_api::database::{DatabaseError, ErrorKind};
use rustix::fs::{FlockOperation, Mode, OFlags, flock, open};
use tokio::sync::Notify;

enum Slot<T> {
    Opening(Arc<Notify>),
    Open { instance: Arc<T>, refs: usize },
    Closing(Arc<Notify>),
}

/// Coordinates in-process sharing of persistent PGlite instances per canonical data directory.
///
/// Mirrors TypeScript `@molecule/api-database-pglite`'s `acquireInstance` / `releaseInstance`:
/// - `memory://` (`key = None`) always opens an independent, unshared instance.
/// - Persistent directories (`key = Some(canonical_path)`) share one live instance and ref count.
/// - Concurrent openers on the same directory deduplicate while opening.
/// - A reopen while the previous last reference is closing waits for shutdown to finish.
pub struct InstanceRegistry<T> {
    slots: Mutex<HashMap<String, Slot<T>>>,
}

impl<T> Default for InstanceRegistry<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> InstanceRegistry<T> {
    pub fn new() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
        }
    }

    /// Number of live references currently held for a canonical data directory key.
    pub fn active_refs(&self, key: &str) -> usize {
        let guard = self
            .slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        match guard.get(key) {
            Some(Slot::Open { refs, .. }) => *refs,
            _ => 0,
        }
    }

    /// Whether a canonical data directory is currently open or opening in this registry.
    pub fn is_open(&self, key: &str) -> bool {
        let guard = self
            .slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        matches!(guard.get(key), Some(Slot::Open { .. } | Slot::Opening(_)))
    }

    /// Number of currently open canonical data directory entries in this registry.
    pub fn open_count(&self) -> usize {
        let guard = self
            .slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        guard
            .values()
            .filter(|slot| matches!(slot, Slot::Open { .. }))
            .count()
    }

    /// Join an already-open instance for `key`, incrementing its ref count.
    /// Returns `None` if `key` is not currently open.
    pub fn join_if_open(self: &Arc<Self>, key: &str) -> Option<InstanceLease<T>> {
        let mut guard = self
            .slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let Some(Slot::Open { instance, refs }) = guard.get_mut(key) else {
            return None;
        };
        *refs += 1;
        let refs_at_acquire = *refs;
        let instance = Arc::clone(instance);
        drop(guard);
        Some(InstanceLease {
            registry: Some(Arc::clone(self)),
            key: Some(key.to_owned()),
            instance,
            released: AtomicBool::new(false),
            refs_at_acquire,
        })
    }

    /// Open or join a shared instance for `key`.
    ///
    /// When `key` is `None` (`memory://`), always invokes `open` and returns an unshared lease.
    pub async fn acquire<F, Fut>(
        self: &Arc<Self>,
        key: Option<String>,
        open: F,
    ) -> Result<InstanceLease<T>, DatabaseError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, DatabaseError>>,
    {
        self.acquire_inner(key, false, open).await
    }

    /// Open a dedicated exclusive instance for `key`.
    ///
    /// Fails with `ErrorKind::Connection` if `key` is already open or opening in this registry,
    /// while still registering the instance so live-pool capture can coordinate with it and
    /// waiting for any in-flight close on `key` to complete first.
    pub async fn acquire_exclusive<F, Fut>(
        self: &Arc<Self>,
        key: Option<String>,
        open: F,
    ) -> Result<InstanceLease<T>, DatabaseError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, DatabaseError>>,
    {
        self.acquire_inner(key, true, open).await
    }

    async fn acquire_inner<F, Fut>(
        self: &Arc<Self>,
        key: Option<String>,
        exclusive: bool,
        open: F,
    ) -> Result<InstanceLease<T>, DatabaseError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, DatabaseError>>,
    {
        let Some(key) = key else {
            let instance = Arc::new(open().await?);
            return Ok(InstanceLease {
                registry: None,
                key: None,
                instance,
                released: AtomicBool::new(false),
                refs_at_acquire: 1,
            });
        };

        loop {
            let wait = {
                let mut guard = self
                    .slots
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                match guard.get_mut(&key) {
                    Some(Slot::Open { instance, refs }) => {
                        if exclusive {
                            return Err(DatabaseError::new(ErrorKind::Connection, None, None));
                        }
                        *refs += 1;
                        let refs_at_acquire = *refs;
                        let instance = Arc::clone(instance);
                        return Ok(InstanceLease {
                            registry: Some(Arc::clone(self)),
                            key: Some(key),
                            instance,
                            released: AtomicBool::new(false),
                            refs_at_acquire,
                        });
                    }
                    Some(Slot::Opening(notify)) => {
                        if exclusive {
                            return Err(DatabaseError::new(ErrorKind::Connection, None, None));
                        }
                        Some(Arc::clone(notify).notified_owned())
                    }
                    Some(Slot::Closing(notify)) => Some(Arc::clone(notify).notified_owned()),
                    None => {
                        let notify = Arc::new(Notify::new());
                        guard.insert(key.clone(), Slot::Opening(Arc::clone(&notify)));
                        None
                    }
                }
            };

            if let Some(notified) = wait {
                notified.await;
                continue;
            }

            let mut cleanup = SlotCleanupGuard {
                registry: Arc::clone(self),
                key: key.clone(),
                armed: true,
            };
            let opened = open().await;
            match opened {
                Ok(instance) => {
                    let instance = Arc::new(instance);
                    let mut guard = self
                        .slots
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    let old = guard.insert(
                        key.clone(),
                        Slot::Open {
                            instance: Arc::clone(&instance),
                            refs: 1,
                        },
                    );
                    cleanup.armed = false;
                    drop(guard);
                    if let Some(Slot::Opening(notify)) = old {
                        notify.notify_waiters();
                    }
                    return Ok(InstanceLease {
                        registry: Some(Arc::clone(self)),
                        key: Some(key),
                        instance,
                        released: AtomicBool::new(false),
                        refs_at_acquire: 1,
                    });
                }
                Err(error) => {
                    // Drop runs `cleanup` synchronously, removing `Slot::Opening` and waking waiters.
                    drop(cleanup);
                    return Err(error);
                }
            }
        }
    }

    fn release_sync(&self, key: &str) {
        let mut guard = self
            .slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let should_remove = match guard.get_mut(key) {
            Some(Slot::Open { refs, .. }) => {
                *refs = refs.saturating_sub(1);
                *refs == 0
            }
            _ => false,
        };
        if should_remove {
            guard.remove(key);
        }
    }
}

struct SlotCleanupGuard<T> {
    registry: Arc<InstanceRegistry<T>>,
    key: String,
    armed: bool,
}

impl<T> Drop for SlotCleanupGuard<T> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let removed = {
            let mut guard = self
                .registry
                .slots
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.remove(&self.key)
        };
        if let Some(Slot::Opening(notify) | Slot::Closing(notify)) = removed {
            notify.notify_waiters();
        }
    }
}

/// One ref-counted handle to a managed instance in an [`InstanceRegistry`].
pub struct InstanceLease<T> {
    registry: Option<Arc<InstanceRegistry<T>>>,
    key: Option<String>,
    instance: Arc<T>,
    released: AtomicBool,
    refs_at_acquire: usize,
}

impl<T> InstanceLease<T> {
    pub fn get(&self) -> &Arc<T> {
        &self.instance
    }

    pub fn key(&self) -> Option<&str> {
        self.key.as_deref()
    }

    /// Reference count observed when this lease was acquired (`> 1` means an existing instance was joined).
    pub fn refs_at_acquire(&self) -> usize {
        self.refs_at_acquire
    }

    /// Current live reference count for this instance.
    pub fn current_refs(&self) -> usize {
        match (&self.registry, &self.key) {
            (Some(registry), Some(key)) => registry.active_refs(key),
            _ => usize::from(!self.released.load(Ordering::Acquire)),
        }
    }

    /// Whether this handle has already been released.
    pub fn is_released(&self) -> bool {
        self.released.load(Ordering::Acquire)
    }

    /// Release this handle's reference. Invokes `close` only when the last reference drops,
    /// keeping the slot in `Closing` state until `close` finishes so concurrent reopeners wait.
    /// Returns `Some(output)` if this release performed the final close, or `None` if already
    /// released or still shared by another handle.
    pub async fn release<R, F, Fut>(&self, close: F) -> Option<R>
    where
        F: FnOnce(Arc<T>) -> Fut,
        Fut: Future<Output = R>,
    {
        if self.released.swap(true, Ordering::AcqRel) {
            return None;
        }
        let (Some(registry), Some(key)) = (&self.registry, &self.key) else {
            return Some(close(Arc::clone(&self.instance)).await);
        };

        let closing_target = {
            let mut guard = registry
                .slots
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            match guard.get_mut(key) {
                Some(Slot::Open { refs, .. }) if *refs > 1 => {
                    *refs -= 1;
                    None
                }
                Some(Slot::Open { .. }) => {
                    let notify = Arc::new(Notify::new());
                    let old = guard.insert(key.clone(), Slot::Closing(Arc::clone(&notify)));
                    let instance = match old {
                        Some(Slot::Open { instance, .. }) => instance,
                        _ => Arc::clone(&self.instance),
                    };
                    Some((instance, notify))
                }
                _ => None,
            }
        };

        let (instance, notify) = closing_target?;

        let mut cleanup = SlotCleanupGuard {
            registry: Arc::clone(registry),
            key: key.clone(),
            armed: true,
        };
        let output = close(instance).await;
        {
            let mut guard = registry
                .slots
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            guard.remove(key);
            cleanup.armed = false;
        }
        notify.notify_waiters();
        Some(output)
    }
}

impl<T> Drop for InstanceLease<T> {
    fn drop(&mut self) {
        if !self.released.swap(true, Ordering::AcqRel)
            && let (Some(registry), Some(key)) = (&self.registry, &self.key)
        {
            registry.release_sync(key);
        }
    }
}

/// Resolve an absolute persistent PGlite directory to its canonical path string, creating
/// missing parent directories as needed (matching TypeScript `acquireInstance`).
pub async fn canonicalize_data_dir(directory: &Path) -> Result<PathBuf, DatabaseError> {
    if !directory.is_absolute() {
        return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
    }
    let name = directory.file_name().ok_or_else(unavailable)?;
    let parent = directory.parent().ok_or_else(unavailable)?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|_| unavailable())?;
    let canonical_parent = tokio::fs::canonicalize(parent)
        .await
        .map_err(|_| unavailable())?;
    let target = canonical_parent.join(name);
    match tokio::fs::symlink_metadata(&target).await {
        Ok(meta) if meta.is_dir() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err(unavailable()),
    }
    if target.to_str().is_none() {
        return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
    }
    Ok(target)
}

/// Acquire the cross-process advisory file lock adjacent to a canonical PGlite data directory.
pub fn acquire_directory_lease(canonical_target: &Path) -> Result<File, DatabaseError> {
    let name = canonical_target.file_name().ok_or_else(unavailable)?;
    let parent = canonical_target.parent().ok_or_else(unavailable)?;
    let mut lease_name = name.to_owned();
    lease_name.push(".molecule-rust-pglite.lock");
    let lease = open(
        parent.join(lease_name),
        OFlags::WRONLY | OFlags::CREATE | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
        Mode::RUSR | Mode::WUSR,
    )
    .map_err(|_| unavailable())?;
    let lease = File::from(lease);
    if !lease.metadata().is_ok_and(|meta| meta.is_file()) {
        return Err(unavailable());
    }
    flock(&lease, FlockOperation::NonBlockingLockExclusive).map_err(|_| unavailable())?;
    Ok(lease)
}

fn unavailable() -> DatabaseError {
    DatabaseError::new(ErrorKind::Connection, None, None)
}
