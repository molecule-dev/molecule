//! Fly Machines adapters for rolling restarts and grow-then-shrink deployments.

mod machines;

pub use machines::{
    Machine, Target, TargetError, assert_homogeneous_fly_machines, parse_fly_duration_ms,
    parse_fly_machine_list, service_check_grace_ms,
};

use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api::deploy_rollout::{Fault, InPlaceInstanceProvider, Instance, InstanceProvider};
use tokio::{io::AsyncReadExt, process::Command, time};

const OUTPUT_LIMIT: usize = 32 * 1024 * 1024;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(300);

/// Executes fixed flyctl arguments. Implementations must keep command output private.
#[async_trait]
pub trait Runner: Send + Sync {
    async fn run(&self, arguments: &[&str]) -> Result<Vec<u8>, Fault>;
}

/// Executes an explicitly configured local flyctl binary without invoking a shell.
pub struct Flyctl {
    executable: PathBuf,
    working_directory: Option<PathBuf>,
}

impl Flyctl {
    pub fn new(executable: PathBuf, working_directory: Option<PathBuf>) -> Result<Self, Fault> {
        if !executable.is_absolute() || working_directory.as_ref().is_some_and(|p| !p.is_absolute())
        {
            return Err(Fault::Unavailable);
        }
        Ok(Self {
            executable,
            working_directory,
        })
    }
}

#[async_trait]
impl Runner for Flyctl {
    async fn run(&self, arguments: &[&str]) -> Result<Vec<u8>, Fault> {
        let mut command = Command::new(&self.executable);
        command
            .args(arguments)
            .env_clear()
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for name in [
            "HOME",
            "XDG_CONFIG_HOME",
            "FLY_API_TOKEN",
            "FLY_ACCESS_TOKEN",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        if let Some(path) = &self.working_directory {
            command.current_dir(path);
        }
        time::timeout(COMMAND_TIMEOUT, async {
            let mut child = command.spawn().map_err(|_| Fault::Unavailable)?;
            let mut output = Vec::new();
            child
                .stdout
                .take()
                .ok_or(Fault::Unavailable)?
                .take((OUTPUT_LIMIT + 1) as u64)
                .read_to_end(&mut output)
                .await
                .map_err(|_| Fault::Unavailable)?;
            if output.len() > OUTPUT_LIMIT
                || !child
                    .wait()
                    .await
                    .map_err(|_| Fault::Unavailable)?
                    .success()
            {
                return Err(Fault::Unavailable);
            }
            Ok(output)
        })
        .await
        .map_err(|_| Fault::TimedOut)?
    }
}

/// API shared by both Fly deployment topologies.
#[derive(Clone)]
pub struct Machines {
    app: String,
    name: String,
    runner: Arc<dyn Runner>,
}

impl Machines {
    pub fn new(app: impl Into<String>, runner: Arc<dyn Runner>) -> Result<Self, Fault> {
        let app = app.into();
        let bytes = app.as_bytes();
        let edge = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
        if bytes.len() > 63
            || !bytes.first().is_some_and(edge)
            || !bytes.last().is_some_and(edge)
            || !bytes.iter().all(|byte| edge(byte) || *byte == b'-')
        {
            return Err(Fault::Rejected(400));
        }
        Ok(Self {
            name: format!("fly:{app}"),
            app,
            runner,
        })
    }

    pub async fn list(&self) -> Result<Vec<Machine>, Fault> {
        let output = self
            .runner
            .run(&["machine", "list", "--app", &self.app, "--json"])
            .await?;
        parse_fly_machine_list(&output).map_err(|_| Fault::Unavailable)
    }

    /// Restart one Machine, starting it explicitly if Fly parks it.
    pub async fn restart(
        &self,
        id: &str,
        budget: Duration,
        polling: Duration,
    ) -> Result<bool, Fault> {
        self.command("restart", id, &[]).await?;
        let polling = polling.max(Duration::from_millis(1));
        let mut waited = Duration::ZERO;
        let mut started = false;
        loop {
            match self.state(id).await?.as_deref() {
                Some("started") => return Ok(true),
                Some("stopped" | "suspended") if !started => {
                    self.command("start", id, &[]).await?;
                    started = true;
                }
                _ => {}
            }
            let remaining = budget.saturating_sub(waited);
            if remaining.is_zero() {
                return Ok(false);
            }
            let step = polling.min(remaining);
            time::sleep(step).await;
            waited = waited.saturating_add(step);
        }
    }

    async fn state(&self, id: &str) -> Result<Option<String>, Fault> {
        Ok(self
            .list()
            .await?
            .into_iter()
            .find(|m| m.instance.id == id)
            .map(|m| m.state))
    }

    async fn instances(&self) -> Result<Vec<Instance>, Fault> {
        Ok(self.list().await?.into_iter().map(|m| m.instance).collect())
    }

    async fn command(&self, action: &str, id: &str, flags: &[&str]) -> Result<(), Fault> {
        if !machines::valid_id(id) {
            return Err(Fault::Rejected(400));
        }
        let mut args = vec!["machine", action, id, "--app", &self.app];
        args.extend_from_slice(flags);
        self.runner.run(&args).await.map(|_| ())
    }
}

#[async_trait]
pub trait InPlaceHooks: Send + Sync {
    async fn is_serving(&self, machine_id: &str) -> Result<bool, Fault>;

    /// Returning false delegates to the built-in restart.
    async fn replace(&self, _machine_id: &str) -> Result<bool, Fault> {
        Ok(false)
    }

    async fn restore(&self, _machine_id: &str) -> Result<(), Fault> {
        Err(Fault::Unsupported)
    }
}

pub struct FlyInPlace {
    machines: Machines,
    hooks: Arc<dyn InPlaceHooks>,
    restart_budget: Duration,
    polling: Duration,
}

impl FlyInPlace {
    pub fn new(machines: Machines, hooks: Arc<dyn InPlaceHooks>) -> Self {
        Self {
            machines,
            hooks,
            restart_budget: Duration::from_secs(360),
            polling: Duration::from_secs(5),
        }
    }

    pub fn with_restart_wait(mut self, budget: Duration, polling: Duration) -> Self {
        self.restart_budget = budget;
        self.polling = polling;
        self
    }
}

#[async_trait]
impl InPlaceInstanceProvider for FlyInPlace {
    fn name(&self) -> Option<&str> {
        Some(&self.machines.name)
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        self.machines.instances().await
    }

    async fn is_serving(&self, machine: &Instance) -> Result<bool, Fault> {
        self.hooks.is_serving(&machine.id).await
    }

    async fn replace(&self, machine: &Instance) -> Result<(), Fault> {
        if self.hooks.replace(&machine.id).await?
            || self
                .machines
                .restart(&machine.id, self.restart_budget, self.polling)
                .await?
        {
            Ok(())
        } else {
            Err(Fault::TimedOut)
        }
    }

    async fn restore(&self, machine: &Instance) -> Result<(), Fault> {
        self.hooks.restore(&machine.id).await
    }
}

#[async_trait]
pub trait InstanceHooks: Send + Sync {
    async fn launch(&self, index: usize) -> Result<Machine, Fault>;
    async fn is_serving(&self, machine: &Instance) -> Result<bool, Fault>;

    async fn join(&self, _machine: &Instance) -> Result<(), Fault> {
        Ok(())
    }

    async fn leave(&self, _machine: &Instance) -> Result<(), Fault> {
        Ok(())
    }
}

pub struct FlyInstances {
    machines: Machines,
    hooks: Arc<dyn InstanceHooks>,
    stop_budget: Duration,
}

impl FlyInstances {
    pub fn new(machines: Machines, hooks: Arc<dyn InstanceHooks>) -> Self {
        Self {
            machines,
            hooks,
            stop_budget: Duration::from_secs(60),
        }
    }

    pub fn with_stop_budget(mut self, budget: Duration) -> Self {
        self.stop_budget = budget;
        self
    }
}

#[async_trait]
impl InstanceProvider for FlyInstances {
    fn name(&self) -> Option<&str> {
        Some(&self.machines.name)
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        self.machines.instances().await
    }

    async fn create(&self, index: usize) -> Result<Instance, Fault> {
        let machine = self.hooks.launch(index).await?;
        if !machines::valid_id(&machine.instance.id) {
            return Err(Fault::Rejected(400));
        }
        Ok(machine.instance)
    }

    async fn wait_ready(&self, machine: &Instance, budget: Duration) -> Result<bool, Fault> {
        match time::timeout(budget, self.is_serving(machine)).await {
            Ok(result) => result,
            Err(_) => Ok(false),
        }
    }

    async fn is_serving(&self, machine: &Instance) -> Result<bool, Fault> {
        self.hooks.is_serving(machine).await
    }

    async fn join(&self, machine: &Instance) -> Result<(), Fault> {
        self.hooks.join(machine).await
    }

    async fn leave(&self, machine: &Instance) -> Result<(), Fault> {
        self.hooks.leave(machine).await
    }

    async fn drain(&self, machine: &Instance, budget: Duration) -> Result<(), Fault> {
        self.machines.command("stop", &machine.id, &[]).await?;
        let budget = budget.min(self.stop_budget);
        let polling = Duration::from_secs(2);
        let mut waited = Duration::ZERO;
        loop {
            match self.machines.state(&machine.id).await?.as_deref() {
                None | Some("stopped" | "destroyed") => return Ok(()),
                _ => {}
            }
            let remaining = budget.saturating_sub(waited);
            if remaining.is_zero() {
                return Ok(());
            }
            let step = polling.min(remaining);
            time::sleep(step).await;
            waited = waited.saturating_add(step);
        }
    }

    async fn destroy(&self, machine: &Instance) -> Result<(), Fault> {
        self.machines
            .command("destroy", &machine.id, &["--force"])
            .await
    }
}
