use std::{
    borrow::Cow,
    io::ErrorKind,
    num::NonZeroU16,
    path::{Path, PathBuf},
    process::{Output, Stdio},
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::staging::{
    Config, Driver, Environment, Health, Kind, LogOptions, Logs, Prerequisites, Service,
    ServiceHealth, Slug, StagingError, Urls,
};
use serde_json::{Value, json};
use tokio::{fs, process::Command, sync::Mutex, time::timeout};
use uuid::Uuid;

use crate::{
    API_DOCKERFILE, APP_DOCKERFILE, ComposeOptions, Database, REQUIRED_COMPOSE_VERSION,
    derive_database_name, fallback_port, generate_compose_with_database, literal, package_name,
    parse_compose_version, parse_service_status,
};

const QUERY_TIMEOUT: Duration = Duration::from_secs(15);
const BUILD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const COMPOSE_FILE: &str = "compose.json";
const ENVIRONMENT_FILE: &str = "environment.json";
const API_IGNORE: &str = concat!(
    "*\n!Cargo.toml\n!Cargo.lock\n!molecule.rust.json\n!src\n!src/**\n",
    "!migrations\nmigrations/**\n!migrations/*.sql\n",
);
const APP_IGNORE: &str = concat!(
    "*\n!package.json\n!package-lock.json\n!app\n!app/package.json\n!app/index.html\n",
    "!app/tsconfig*.json\n!app/vite.config.*\n!app/src\n!app/src/**\n!app/public\n!app/public/**\n",
);

/// Where the generated Cargo project lives relative to the configured project.
#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Layout {
    Standalone,
    React,
}

/// Staging deployment through Docker Compose. Each branch owns its generated files.
pub struct ComposeDriver {
    docker: PathBuf,
    layout: Layout,
    api_crate: String,
    lifecycle: Mutex<()>,
}

impl ComposeDriver {
    pub fn new(layout: Layout, api_crate: impl Into<String>) -> Result<Self, StagingError> {
        let api_crate = api_crate.into();
        if !package_name(&api_crate) {
            return Err(StagingError::InvalidConfiguration);
        }
        Ok(Self {
            docker: "docker".into(),
            layout,
            api_crate,
            lifecycle: Mutex::new(()),
        })
    }

    /// Use an explicitly selected Docker executable.
    pub fn with_docker_path(mut self, executable: impl Into<PathBuf>) -> Self {
        self.docker = executable.into();
        self
    }

    async fn compose(
        &self,
        config: &Config,
        directory: &Path,
        slug: &Slug,
        arguments: &[&str],
        limit: Duration,
    ) -> Result<Output, StagingError> {
        let path = directory.join(COMPOSE_FILE);
        match fs::symlink_metadata(&path).await {
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) => return Err(StagingError::InvalidConfiguration),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(StagingError::NotFound);
            }
            Err(_) => return Err(StagingError::OperationFailed),
        }
        let mut command = Command::new(&self.docker);
        command
            .args([
                "compose",
                "--project-name",
                &format!("staging-{slug}"),
                "-f",
            ])
            .arg(path)
            .args(arguments)
            .current_dir(&config.project_path)
            .envs(&config.env_overrides);
        run(&mut command, limit).await
    }
}

#[async_trait]
impl Driver for ComposeDriver {
    fn name(&self) -> &str {
        "docker-compose"
    }

    async fn check_prerequisites(&self) -> Result<Prerequisites, StagingError> {
        let mut missing = Vec::new();
        if run(Command::new(&self.docker).arg("--version"), QUERY_TIMEOUT)
            .await
            .is_err()
        {
            missing.push("docker".to_owned());
        }
        match run(
            Command::new(&self.docker).args(["compose", "version"]),
            QUERY_TIMEOUT,
        )
        .await
        {
            Ok(output) => {
                if let Some(version) =
                    parse_compose_version(&String::from_utf8_lossy(&output.stdout))
                        .filter(|version| *version < REQUIRED_COMPOSE_VERSION)
                {
                    missing.push(format!(
                        "docker-compose >= {}.{} (found {}.{})",
                        REQUIRED_COMPOSE_VERSION.major,
                        REQUIRED_COMPOSE_VERSION.minor,
                        version.major,
                        version.minor,
                    ));
                }
            }
            Err(_) => missing.push("docker-compose".to_owned()),
        }
        Ok(Prerequisites {
            met: missing.is_empty(),
            missing,
        })
    }

    async fn up(&self, env: &Environment, config: &Config) -> Result<Urls, StagingError> {
        let _lifecycle = self.lifecycle.lock().await;
        if config.env_overrides.keys().any(|name| !env_name(name)) {
            return Err(StagingError::InvalidConfiguration);
        }
        let project = fs::canonicalize(&config.project_path)
            .await
            .map_err(|_| StagingError::InvalidConfiguration)?;
        let api_directory = if self.layout == Layout::React {
            project.join("api")
        } else {
            project.clone()
        };
        let database = selected_database(&api_directory).await?;
        let (api_port, app_port, database_port) = ports(env, config, self.layout, database)?;
        let root = stage_root(&project, true).await?;
        let directory = child_directory(&root, env.slug.as_str(), true).await?;
        let api_context = api_directory
            .to_str()
            .ok_or(StagingError::InvalidConfiguration)?;
        let app_context = project.to_str().ok_or(StagingError::InvalidConfiguration)?;
        let database_name = derive_database_name(env.slug.as_str());
        let mut compose = generate_compose_with_database(
            env,
            &ComposeOptions {
                api_port,
                app_port,
                database_port,
                api_context,
                app_context,
                api_crate: &self.api_crate,
                database_name: &database_name,
            },
            database,
        )?;
        let urls = Urls {
            api: Some(format!("http://localhost:{api_port}")),
            app: app_port.map(|port| format!("http://localhost:{port}")),
        };
        let api_file = directory.join("Dockerfile.api");
        compose["services"]["api"]["build"]["dockerfile"] = dockerfile_path(&api_file)?;
        let dockerfile = api_dockerfile(&api_directory).await?;
        replace(&api_file, dockerfile.as_bytes()).await?;
        replace(
            &directory.join("Dockerfile.api.dockerignore"),
            API_IGNORE.as_bytes(),
        )
        .await?;
        if let Some(origin) = &urls.app {
            let app_file = directory.join("Dockerfile.app");
            compose["services"]["app"]["build"]["dockerfile"] = dockerfile_path(&app_file)?;
            compose["services"]["api"]["environment"]["APP_ORIGIN"] = Value::String(origin.clone());
            replace(&app_file, APP_DOCKERFILE.as_bytes()).await?;
            replace(
                &directory.join("Dockerfile.app.dockerignore"),
                APP_IGNORE.as_bytes(),
            )
            .await?;
        }
        let environment = compose["services"]["api"]["environment"]
            .as_object_mut()
            .expect("generated API environment is a mapping");
        for name in config.env_overrides.keys() {
            // Compose resolves null values from its process environment at runtime.
            environment.entry(name.clone()).or_insert(Value::Null);
        }
        let mut saved = env.clone();
        saved.api_url.clone_from(&urls.api);
        saved.app_url.clone_from(&urls.app);
        saved.driver = self.name().to_owned();
        let mut metadata = serde_json::Map::from_iter([
            ("apiPort".to_owned(), json!(api_port)),
            ("dbPort".to_owned(), json!(database_port)),
        ]);
        if let Some(app_port) = app_port {
            metadata.insert("appPort".to_owned(), json!(app_port));
        }
        saved.driver_meta = Some(metadata);
        replace_json(&directory.join(ENVIRONMENT_FILE), &saved).await?;
        replace_json(&directory.join(COMPOSE_FILE), &compose).await?;
        self.compose(
            config,
            &directory,
            &env.slug,
            &["up", "-d", "--build", "--wait"],
            BUILD_TIMEOUT,
        )
        .await?;
        Ok(urls)
    }

    async fn down(&self, env: &Environment, config: &Config) -> Result<(), StagingError> {
        let _lifecycle = self.lifecycle.lock().await;
        let directory = match stage_directory(&config.project_path, &env.slug).await {
            Ok(directory) => directory,
            Err(StagingError::NotFound) => return Ok(()),
            Err(error) => return Err(error),
        };
        match self
            .compose(
                config,
                &directory,
                &env.slug,
                &["down", "--volumes"],
                QUERY_TIMEOUT,
            )
            .await
        {
            Ok(_) | Err(StagingError::NotFound) => {}
            Err(error) => return Err(error),
        }
        for name in [
            COMPOSE_FILE,
            ENVIRONMENT_FILE,
            "Dockerfile.api",
            "Dockerfile.app",
            "Dockerfile.api.dockerignore",
            "Dockerfile.app.dockerignore",
        ] {
            match fs::remove_file(directory.join(name)).await {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err(StagingError::OperationFailed),
            }
        }
        match fs::remove_dir(directory).await {
            Ok(()) => Ok(()),
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::DirectoryNotEmpty | ErrorKind::NotFound
                ) =>
            {
                Ok(())
            }
            Err(_) => Err(StagingError::OperationFailed),
        }
    }

    async fn health(&self, env: &Environment, config: &Config) -> Result<Health, StagingError> {
        let services = match stage_directory(&config.project_path, &env.slug).await {
            Ok(directory) => self
                .compose(
                    config,
                    &directory,
                    &env.slug,
                    &["ps", "--format", "json"],
                    QUERY_TIMEOUT,
                )
                .await
                .and_then(|output| parse_service_status(&String::from_utf8_lossy(&output.stdout))),
            Err(error) => Err(error),
        };
        let with_app = self.layout == Layout::React;
        let health = |name| {
            let (healthy, status) = match &services {
                Ok(services) => services
                    .iter()
                    .find(|service| service.service == name)
                    .map_or((false, "not found"), |service| {
                        (service.healthy(), service.status())
                    }),
                Err(_) => (false, "unreachable"),
            };
            (
                healthy,
                ServiceHealth {
                    status: status.to_owned(),
                    latency_ms: None,
                },
            )
        };
        let (api_running, api) = health("api");
        let (app_running, app) = health("app");
        Ok(Health {
            healthy: api_running && (!with_app || app_running),
            api: Some(api),
            app: with_app.then_some(app),
        })
    }

    async fn logs(
        &self,
        env: &Environment,
        config: &Config,
        options: LogOptions,
    ) -> Result<Logs, StagingError> {
        if options.follow || (options.service == Service::App && self.layout == Layout::Standalone)
        {
            return Err(StagingError::InvalidConfiguration);
        }
        let directory = stage_directory(&config.project_path, &env.slug).await?;
        let tail = options.tail.unwrap_or(100).to_string();
        let mut args = vec!["logs", "--tail", &tail];
        match options.service {
            Service::Api => args.push("api"),
            Service::App => args.push("app"),
            Service::All => {}
        }
        let output = self
            .compose(config, &directory, &env.slug, &args, QUERY_TIMEOUT)
            .await?;
        let lines = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect();
        Ok(Logs {
            lines,
            service: options.service,
        })
    }

    async fn list(&self, config: &Config) -> Result<Vec<Environment>, StagingError> {
        let root = match stage_root(&config.project_path, false).await {
            Ok(root) => root,
            Err(StagingError::NotFound) => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut dirs = fs::read_dir(root)
            .await
            .map_err(|_| StagingError::OperationFailed)?;
        let mut environments = Vec::new();
        while let Some(entry) = dirs
            .next_entry()
            .await
            .map_err(|_| StagingError::OperationFailed)?
        {
            let Some(slug) = entry
                .file_name()
                .into_string()
                .ok()
                .and_then(|name| Slug::try_from(name).ok())
            else {
                continue;
            };
            if !entry
                .file_type()
                .await
                .map_err(|_| StagingError::OperationFailed)?
                .is_dir()
                || !fs::try_exists(entry.path().join(COMPOSE_FILE))
                    .await
                    .map_err(|_| StagingError::OperationFailed)?
            {
                continue;
            }
            let mut env: Environment = match fs::read(entry.path().join(ENVIRONMENT_FILE)).await {
                Ok(bytes) => {
                    serde_json::from_slice(&bytes).map_err(|_| StagingError::OperationFailed)?
                }
                Err(error) if error.kind() == ErrorKind::NotFound => Environment {
                    slug: slug.clone(),
                    branch: slug.to_string(),
                    kind: Kind::Staging,
                    name: format!("staging-{slug}"),
                    created_at: String::new(),
                    api_url: None,
                    app_url: None,
                    driver: self.name().to_owned(),
                    driver_meta: None,
                },
                Err(_) => return Err(StagingError::OperationFailed),
            };
            env.slug = slug;
            environments.push(env);
        }
        environments.sort_unstable_by(|left, right| left.slug.cmp(&right.slug));
        Ok(environments)
    }
}

async fn run(command: &mut Command, limit: Duration) -> Result<Output, StagingError> {
    let output = timeout(
        limit,
        command.kill_on_drop(true).stdin(Stdio::null()).output(),
    )
    .await
    .map_err(|_| StagingError::OperationFailed)?
    .map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            StagingError::Unavailable
        } else {
            StagingError::OperationFailed
        }
    })?;
    if output.status.success() {
        Ok(output)
    } else {
        Err(StagingError::OperationFailed)
    }
}

async fn stage_root(project: &Path, create: bool) -> Result<PathBuf, StagingError> {
    let project = fs::canonicalize(project)
        .await
        .map_err(|_| StagingError::InvalidConfiguration)?;
    let metadata = child_directory(&project, ".molecule", create).await?;
    child_directory(&metadata, "staging", create).await
}

async fn stage_directory(project: &Path, slug: &Slug) -> Result<PathBuf, StagingError> {
    let root = stage_root(project, false).await?;
    child_directory(&root, slug.as_str(), false).await
}

async fn selected_database(api: &Path) -> Result<Database, StagingError> {
    #[derive(serde::Deserialize)]
    struct Manifest {
        database: Database,
    }

    match fs::read(api.join("molecule.rust.json")).await {
        Ok(bytes) => serde_json::from_slice::<Manifest>(&bytes)
            .map(|manifest| manifest.database)
            .map_err(|_| StagingError::InvalidConfiguration),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Database::PostgreSql),
        Err(_) => Err(StagingError::InvalidConfiguration),
    }
}

async fn api_dockerfile(api: &Path) -> Result<Cow<'static, str>, StagingError> {
    let directory = api.join("migrations");
    match fs::symlink_metadata(&directory).await {
        Ok(metadata) if metadata.is_dir() => {}
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(API_DOCKERFILE.into()),
        _ => return Err(StagingError::InvalidConfiguration),
    }
    let mut entries = fs::read_dir(directory)
        .await
        .map_err(|_| StagingError::InvalidConfiguration)?;
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| StagingError::InvalidConfiguration)?
    {
        if entry
            .path()
            .extension()
            .is_some_and(|suffix| suffix == "sql")
            && entry
                .file_type()
                .await
                .map_err(|_| StagingError::InvalidConfiguration)?
                .is_file()
        {
            return Ok(API_DOCKERFILE
                .replacen(
                    "WORKDIR /app\n",
                    "WORKDIR /app\nCOPY migrations/ ./migrations/\n",
                    1,
                )
                .into());
        }
    }
    Ok(API_DOCKERFILE.into())
}

async fn child_directory(parent: &Path, name: &str, create: bool) -> Result<PathBuf, StagingError> {
    let path = parent.join(name);
    if create {
        match fs::create_dir(&path).await {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(_) => return Err(StagingError::OperationFailed),
        }
    }
    match fs::symlink_metadata(&path).await {
        Ok(metadata) if metadata.is_dir() => Ok(path),
        Err(error) if error.kind() == ErrorKind::NotFound => Err(StagingError::NotFound),
        _ => Err(StagingError::InvalidConfiguration),
    }
}

fn dockerfile_path(path: &Path) -> Result<Value, StagingError> {
    Ok(Value::String(literal(
        path.to_str().ok_or(StagingError::InvalidConfiguration)?,
    )))
}

fn env_name(name: &str) -> bool {
    let mut chars = name.bytes();
    chars
        .next()
        .is_some_and(|byte| byte == b'_' || byte.is_ascii_alphabetic())
        && chars.all(|byte| byte == b'_' || byte.is_ascii_alphanumeric())
}

async fn replace_json(path: &Path, value: &impl serde::Serialize) -> Result<(), StagingError> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| StagingError::OperationFailed)?;
    replace(path, &bytes).await
}

async fn replace(path: &Path, bytes: &[u8]) -> Result<(), StagingError> {
    let temporary = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(&temporary, bytes)
        .await
        .map_err(|_| StagingError::OperationFailed)?;
    if fs::rename(&temporary, path).await.is_err() {
        // The destination remains intact if the atomic replacement fails.
        let _cleanup = fs::remove_file(temporary).await;
        return Err(StagingError::OperationFailed);
    }
    Ok(())
}

fn ports(
    env: &Environment,
    config: &Config,
    layout: Layout,
    database: Database,
) -> Result<(NonZeroU16, Option<NonZeroU16>, NonZeroU16), StagingError> {
    let fixed = |port| NonZeroU16::new(port).expect("valid staging default port");
    let needed: u16 = match (layout, database) {
        (Layout::React, Database::PostgreSql) => 3,
        (Layout::React, Database::Sqlite) | (Layout::Standalone, Database::PostgreSql) => 2,
        (Layout::Standalone, Database::Sqlite) => 1,
    };
    let defaults = if let Some(range) = &config.port_range {
        let first = range.start().get();
        let span = range
            .end()
            .get()
            .checked_sub(first)
            .ok_or(StagingError::InvalidConfiguration)?;
        if span >= 2 {
            let width = NonZeroU16::new(span - 1).ok_or(StagingError::InvalidConfiguration)?;
            let start = fallback_port(*range.start(), env.slug.as_str(), width)?.get();
            [fixed(start), fixed(start + 1), fixed(start + 2)]
        } else if span == 1 && needed <= 2 {
            [fixed(first), fixed(first + 1), fixed(first + 1)]
        } else if span == 0 && needed == 1 {
            [fixed(first), fixed(first), fixed(first)]
        } else {
            return Err(StagingError::InvalidConfiguration);
        }
    } else {
        [
            fallback_port(fixed(4001), env.slug.as_str(), fixed(100))?,
            fallback_port(fixed(5174), env.slug.as_str(), fixed(100))?,
            fallback_port(fixed(5433), env.slug.as_str(), fixed(100))?,
        ]
    };
    let configured = |key, fallback| match env.driver_meta.as_ref().and_then(|meta| meta.get(key)) {
        Some(value) => value
            .as_u64()
            .and_then(|value| u16::try_from(value).ok())
            .and_then(NonZeroU16::new)
            .ok_or(StagingError::InvalidConfiguration),
        None => Ok(fallback),
    };
    let api = configured("apiPort", defaults[0])?;
    let database = configured("dbPort", defaults[2])?;
    let app = (layout == Layout::React)
        .then(|| configured("appPort", defaults[1]))
        .transpose()?;
    Ok((api, app, database))
}
