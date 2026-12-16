use std::fs;
use std::num::NonZeroU16;
use std::process::Command;

use molecule_api::staging::{
    Config, Driver, Environment, Kind, LogOptions, Service, Slug, StagingError,
};
use molecule_api_staging_docker_compose::{
    API_DOCKERFILE, APP_DOCKERFILE, ComposeDriver, ComposeOptions, Database, Layout,
    NODE_DEPLOYMENT_IMAGE, REQUIRED_COMPOSE_VERSION, Version, container_status, fallback_port,
    generate_compose, generate_compose_with_database, generate_nginx_conf,
    is_compose_version_sufficient, is_container_healthy, parse_compose_version,
    parse_service_status,
};
use serde_json::{Value, json};
use uuid::Uuid;

fn port(value: u16) -> NonZeroU16 {
    NonZeroU16::new(value).unwrap()
}

fn environment() -> Environment {
    Environment {
        slug: Slug::from_branch("rust-staging-fixture").unwrap(),
        branch: "rust/staging-${literal}".to_owned(),
        name: "staging-rust-staging-fixture".to_owned(),
        kind: Kind::Staging,
        created_at: "2026-12-07T08:00:00.000Z".to_owned(),
        api_url: None,
        app_url: None,
        driver: "docker-compose".to_owned(),
        driver_meta: None,
    }
}

fn options() -> ComposeOptions<'static> {
    ComposeOptions {
        api_port: port(48_001),
        app_port: Some(port(48_002)),
        database_port: port(48_003),
        api_context: "./api",
        app_context: ".",
        api_crate: "rust-api-fixture",
        database_name: "rust-staging-fixture",
    }
}

#[test]
fn staging_compose_projects_have_distinct_ports_and_sanitized_runtime_env() {
    let env = environment();
    let mut options = options();
    let document = generate_compose(&env, &options).unwrap();
    assert_eq!(document["name"], "staging-rust-staging-fixture");
    assert_eq!(
        document["services"]["api"]["ports"][0],
        "127.0.0.1:48001:4000"
    );
    assert_eq!(
        document["services"]["app"]["ports"][0],
        "127.0.0.1:48002:80"
    );
    assert_eq!(
        document["services"]["db"]["ports"][0],
        "127.0.0.1:48003:5432"
    );
    assert_eq!(
        document["services"]["db"]["environment"]["POSTGRES_DB"],
        "rust-staging-fixture"
    );
    assert_eq!(
        document["services"]["api"]["environment"]["DATABASE_URL"],
        "postgresql://molecule@db:5432/rust-staging-fixture?sslmode=disable"
    );
    assert_eq!(
        document["services"]["api"]["environment"]["PGPASSWORD"],
        document["services"]["db"]["environment"]["POSTGRES_PASSWORD"]
    );
    assert_eq!(
        document["services"]["api"]["environment"]["STAGING_BRANCH"],
        "rust/staging-$${literal}"
    );
    assert!(
        document["services"]["api"]["environment"]["MOLECULE_SESSION_KEY"]
            .as_str()
            .unwrap()
            .starts_with("${MOLECULE_SESSION_KEY:?")
    );
    assert_eq!(
        document["services"]["app"]["build"]["args"]["VITE_API_URL"],
        "/api"
    );
    assert!(API_DOCKERFILE.contains("cargo build --locked --release"));
    assert!(!API_DOCKERFILE.contains("COPY . ."));
    assert!(APP_DOCKERFILE.contains("proxy_pass http://api:4000"));
    assert!(APP_DOCKERFILE.contains("location /health/ { proxy_pass http://api:4000; }"));
    options.app_port = None;
    let standalone = generate_compose(&env, &options).unwrap();
    assert!(standalone["services"].get("app").is_none());
    options.app_port = Some(options.api_port);
    assert_eq!(
        generate_compose(&env, &options),
        Err(StagingError::InvalidConfiguration)
    );
}

struct Fixture(Config);

impl Fixture {
    fn new() -> Self {
        let project_path =
            std::env::temp_dir().join(format!("rust-compose-{}", Uuid::new_v4().simple()));
        fs::create_dir(&project_path).unwrap();
        Self(Config {
            name: "rust-compose".into(),
            project_path,
            port_range: None,
            env_overrides: Default::default(),
        })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _cleanup = fs::remove_dir_all(&self.0.project_path);
    }
}

// Serialize tests that write and execute temporary shell scripts in the same process:
// on Linux, another test's concurrent `fork` can inherit the writable fd briefly and
// cause `execve` to fail with `ETXTBSY` (rust-lang/rust#114554).
#[cfg(unix)]
static DOCKER_STUB_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(unix)]
#[tokio::test]
async fn staging_compose_driver_manages_branch_lifecycle_and_preserves_failed_cleanup() {
    use std::os::unix::fs::PermissionsExt;

    let _guard = DOCKER_STUB_LOCK.lock().await;
    let mut fixture = Fixture::new();
    let config = &mut fixture.0;
    let docker = config.project_path.join("rust-docker-fixture");
    fs::write(&docker, r#"#!/bin/sh
set -eu
case "$*" in
    '--version') printf '%s\n' 'Docker version 28.0.0' ;;
    'compose version') printf '%s\n' 'Docker Compose version v2.24.5' ;;
    'compose --project-name staging-rust-'*' up -d --build --wait') : ;;
    'compose --project-name staging-rust-'*' down --volumes') test "${RUST_FAIL_DOWN:-0}" = 0 ;;
    'compose --project-name staging-rust-'*' ps --format json')
        printf '%s\n' '{"Service":"api","State":"running","Health":"healthy"}' '{"Service":"app","State":"running"}' ;;
    'compose --project-name staging-rust-'*' logs --tail 2 api')
        printf '%s\n' 'rust-api startup' 'rust-api ready' ;;
    *) exit 11 ;;
esac
"#).unwrap();
    fs::set_permissions(&docker, fs::Permissions::from_mode(0o700)).unwrap();
    config.port_range = Some(port(49001)..=port(49003));
    config
        .env_overrides
        .insert("RUST_RUNTIME_VALUE".into(), "rust-ephemeral-value".into());
    let api = config.project_path.join("api");
    fs::create_dir_all(api.join("migrations")).unwrap();
    fs::write(
        api.join("molecule.rust.json"),
        br#"{"version":1,"database":"@molecule/api-database-sqlite","injected":[]}"#,
    )
    .unwrap();
    fs::write(
        api.join("migrations/rust-fixture.sql"),
        b"CREATE TABLE rust_fixture (id TEXT PRIMARY KEY);",
    )
    .unwrap();
    let driver = ComposeDriver::new(Layout::React, "rust-api")
        .unwrap()
        .with_docker_path(docker.clone());
    let prereqs = driver.check_prerequisites().await.unwrap();
    assert!(prereqs.met, "prerequisites missing: {:?}", prereqs.missing);
    let mut first = environment();
    first.driver_meta = Some(
        json!({"apiPort":49100, "dbPort":49102, "discarded":"rust-unowned"})
            .as_object()
            .unwrap()
            .clone(),
    );
    let mut second = environment();
    second.slug = Slug::from_branch("rust-second").unwrap();
    assert!(driver.list(config).await.unwrap().is_empty());
    let urls = driver.up(&first, config).await.unwrap();
    assert_eq!(urls.api.as_deref(), Some("http://localhost:49100"));
    assert_eq!(urls.app.as_deref(), Some("http://localhost:49002"));
    let standalone = ComposeDriver::new(Layout::Standalone, "rust-api")
        .unwrap()
        .with_docker_path(docker);
    assert!(standalone.up(&second, config).await.unwrap().app.is_none());
    assert!(standalone.health(&second, config).await.unwrap().healthy);
    assert!(
        standalone
            .health(&second, config)
            .await
            .unwrap()
            .app
            .is_none()
    );
    assert!(driver.health(&first, config).await.unwrap().healthy);
    let stage = config
        .project_path
        .join(".molecule/staging")
        .join(first.slug.as_str());
    let compose = fs::read(stage.join("compose.json")).unwrap();
    let manifest: Value = serde_json::from_slice(&compose).unwrap();
    assert_eq!(
        manifest["services"]["api"]["environment"]["APP_ORIGIN"],
        "http://localhost:49002"
    );
    assert_eq!(
        manifest["services"]["api"]["environment"]["DATABASE_URL"],
        "sqlite:///var/lib/molecule/rust-molecule.sqlite3"
    );
    assert!(manifest["services"].get("db").is_none());
    assert!(manifest["services"]["api"].get("depends_on").is_none());
    assert!(
        manifest["services"]["api"]["environment"]
            .get("PGPASSWORD")
            .is_none()
    );
    assert_eq!(manifest["volumes"], json!({"sqlite":{}}));
    assert_eq!(
        manifest["services"]["api"]["volumes"],
        json!(["sqlite:/var/lib/molecule"])
    );
    assert!(
        fs::read_to_string(stage.join("Dockerfile.api"))
            .unwrap()
            .contains("WORKDIR /app\nCOPY migrations/ ./migrations/\nUSER 65532:65532")
    );
    assert_eq!(
        manifest["services"]["api"]["environment"]
            .as_object()
            .unwrap()
            .get("RUST_RUNTIME_VALUE"),
        Some(&Value::Null)
    );
    assert!(
        !std::str::from_utf8(&compose)
            .unwrap()
            .contains("rust-ephemeral-value")
    );
    let ignore = fs::read_to_string(stage.join("Dockerfile.api.dockerignore")).unwrap();
    assert!(ignore.starts_with("*\n!Cargo.toml"));
    assert!(ignore.contains("migrations/**\n!migrations/*.sql"));
    assert!(
        manifest["services"]["api"]["build"]["dockerfile"]
            .as_str()
            .unwrap()
            .ends_with("Dockerfile.api")
    );
    assert!(
        fs::read_to_string(stage.join("Dockerfile.app"))
            .unwrap()
            .contains("proxy_pass http://api:4000")
    );
    let stored: Value =
        serde_json::from_slice(&fs::read(stage.join("environment.json")).unwrap()).unwrap();
    assert!(stored["driverMeta"].get("discarded").is_none());
    let tail = driver
        .logs(
            &first,
            config,
            LogOptions {
                service: Service::Api,
                tail: Some(2),
                follow: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(tail.lines, ["rust-api startup", "rust-api ready"]);
    assert!(matches!(
        driver
            .logs(
                &first,
                config,
                LogOptions {
                    follow: true,
                    ..LogOptions::default()
                }
            )
            .await,
        Err(StagingError::InvalidConfiguration)
    ));

    config
        .env_overrides
        .insert("RUST_FAIL_DOWN".into(), "1".into());
    assert_eq!(
        driver.down(&first, config).await,
        Err(StagingError::OperationFailed)
    );
    assert_eq!(driver.list(config).await.unwrap().len(), 2);
    config.env_overrides.clear();
    fs::write(stage.join("rust-user-file"), b"retain").unwrap();
    driver.down(&first, config).await.unwrap();
    assert!(stage.join("rust-user-file").is_file());
    assert_eq!(driver.list(config).await.unwrap()[0].slug, second.slug);
    standalone.down(&second, config).await.unwrap();
    driver.down(&first, config).await.unwrap();
    assert!(driver.list(config).await.unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires local Docker Compose and the redis:7-alpine fixture image"]
async fn staging_compose_live_status_logs_and_teardown_of_an_isolated_project() {
    let fixture = Fixture::new();
    let config = &fixture.0;
    let mut env = environment();
    env.slug = Slug::from_branch(&format!("rust-{}", Uuid::new_v4().simple())).unwrap();
    let project = format!("staging-{}", env.slug);
    let directory = config
        .project_path
        .join(".molecule/staging")
        .join(env.slug.as_str());
    fs::create_dir_all(&directory).unwrap();
    let manifest = directory.join("compose.json");
    fs::write(&manifest, serde_json::to_vec(&json!({
        "name": project, "services": { "api": { "image": "redis:7-alpine",
            "pull_policy":"never", "command":["redis-server","--save","","--appendonly","no"],
            "healthcheck":{"test":["CMD","redis-cli","ping"],"interval":"1s","timeout":"1s","retries":8}
        }}
    })).unwrap()).unwrap();
    let driver = ComposeDriver::new(Layout::Standalone, "rust-api").unwrap();
    let start = Command::new("docker")
        .args(["compose", "--project-name", &project, "-f"])
        .arg(&manifest)
        .args(["up", "-d", "--wait"])
        .output()
        .unwrap();
    let verification = async {
        let prerequisites = driver.check_prerequisites().await?;
        let environments = driver.list(config).await?;
        let health = driver.health(&env, config).await?;
        let logs = driver
            .logs(
                &env,
                config,
                LogOptions {
                    service: Service::Api,
                    tail: Some(20),
                    follow: false,
                },
            )
            .await?;
        Ok::<_, StagingError>((prerequisites, environments, health, logs))
    }
    .await;
    let teardown = driver.down(&env, config).await;
    teardown.unwrap();
    assert!(
        start.status.success(),
        "the isolated Compose fixture started"
    );
    let (prerequisites, environments, health, logs) = verification.unwrap();
    assert!(prerequisites.met);
    assert_eq!(environments[0].slug, env.slug);
    assert!(health.healthy);
    assert!(logs.lines.iter().any(|line| {
        line.to_ascii_lowercase()
            .contains("ready to accept connections")
    }));
    assert!(driver.list(config).await.unwrap().is_empty());
}

#[test]
fn staging_compose_version_fallback_and_health_match_upstream_contract() {
    assert_eq!(
        parse_compose_version("Docker Compose version v2.24.5"),
        Some(REQUIRED_COMPOSE_VERSION)
    );
    assert!(parse_compose_version("2.23.9").unwrap() < REQUIRED_COMPOSE_VERSION);
    assert_eq!(
        parse_compose_version("3.0.1"),
        Some(Version { major: 3, minor: 0 })
    );
    assert_eq!(parse_compose_version("unavailable"), None);
    assert_eq!(
        fallback_port(port(48_000), "rust-a", port(100)),
        Ok(port(48_013))
    );
    assert_eq!(
        fallback_port(port(48_000), "rust-b", port(100)),
        Ok(port(48_056))
    );
    assert_eq!(
        fallback_port(port(u16::MAX), "rust-a", port(100)),
        Err(StagingError::InvalidConfiguration)
    );
    let rows = parse_service_status(concat!(
        "{\"Service\":\"api\",\"State\":\"running\",\"Health\":\"starting\"}\n",
        "{\"Service\":\"app\",\"State\":\"running\"}\n",
        "{\"Service\":\"db\",\"State\":\"running\",\"Health\":\"healthy\"}\n",
    ))
    .unwrap();
    assert_eq!(
        rows.iter().map(|row| row.status()).collect::<Vec<_>>(),
        ["starting", "running", "healthy"]
    );
    assert_eq!(
        rows.iter().map(|row| row.healthy()).collect::<Vec<_>>(),
        [false, true, true]
    );
    assert_eq!(
        parse_service_status(r#"[{"Service":"api","State":"exited"}]"#).unwrap()[0].status(),
        "exited"
    );
}

#[test]
#[ignore = "requires Docker Compose v2.24 or newer on the local fixture host"]
fn staging_compose_live_cli_validates_standalone_and_react_plans() {
    let root = std::env::temp_dir().join(format!("rust-compose-plan-{}", Uuid::new_v4()));
    fs::create_dir_all(root.join("api")).unwrap();
    let compose = root.join("compose.json");
    fs::write(root.join("api/Dockerfile.api"), API_DOCKERFILE).unwrap();
    fs::write(root.join("Dockerfile.app"), APP_DOCKERFILE).unwrap();
    let env = environment();
    for app_port in [None, Some(port(48_002))] {
        let options = ComposeOptions {
            app_port,
            ..options()
        };
        for database in [Database::Sqlite, Database::PostgreSql] {
            let document = generate_compose_with_database(&env, &options, database).unwrap();
            fs::write(&compose, serde_json::to_vec_pretty(&document).unwrap()).unwrap();
            let mut command = Command::new("docker");
            command
                .args(["compose", "-f"])
                .arg(&compose)
                .args(["config", "--quiet"])
                .current_dir(&root)
                .env(
                    "MOLECULE_SESSION_KEY",
                    "rust-compose-test-key-length-is-over-32",
                );
            if database == Database::Sqlite {
                command.env_remove("MOLECULE_STAGING_DB_PASSWORD");
            } else {
                command.env("MOLECULE_STAGING_DB_PASSWORD", "rust-compose-fixture");
            }
            if !command.output().is_ok_and(|output| output.status.success()) {
                fs::remove_dir_all(&root).unwrap();
                panic!("the local Docker Compose CLI could not validate the {database:?} plan");
            }
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn staging_compose_handles_digit_and_long_slugs_nginx_caching_ndjson_noise_and_not_found() {
    use std::os::unix::fs::PermissionsExt;

    let _guard = DOCKER_STUB_LOCK.lock().await;
    assert!(NODE_DEPLOYMENT_IMAGE.starts_with("node:"));
    assert!(is_compose_version_sufficient(REQUIRED_COMPOSE_VERSION));
    assert!(!is_compose_version_sufficient(Version {
        major: 2,
        minor: 23
    }));

    let nginx = generate_nginx_conf();
    assert!(nginx.contains("add_header Cache-Control \"no-cache\";"));
    assert!(nginx.contains("location ~ ^/(assets|_app/immutable)/"));
    assert!(nginx.contains("public, max-age=31536000, immutable"));
    assert!(APP_DOCKERFILE.contains("add_header Cache-Control \"no-cache\";"));
    assert!(APP_DOCKERFILE.contains("public, max-age=31536000, immutable"));

    // parse_service_status ignores non-JSON warning lines in NDJSON output.
    let noisy = parse_service_status(concat!(
        "level=warning msg=\"orphan containers found\"\n",
        "{\"Service\":\"api\",\"State\":\"running\",\"Health\":\"healthy\"}\n",
        "some extra warning\n",
    ))
    .unwrap();
    assert_eq!(noisy.len(), 1);
    assert!(is_container_healthy(&noisy[0]));
    assert_eq!(container_status(&noisy[0]), "healthy");

    // Digit-leading and 63-char slugs + 1-port SQLite range + absent container "not found" status.
    let mut fixture = Fixture::new();
    let config = &mut fixture.0;
    let docker = config.project_path.join("docker-stub");
    fs::write(
        &docker,
        r#"#!/bin/sh
set -eu
case "$*" in
    '--version') printf '%s\n' 'Docker version 28.0.0' ;;
    'compose version') printf '%s\n' 'Docker Compose version v2.20.0' ;;
    *' up -d --build --wait') : ;;
    *' ps --format json') printf '%s\n' 'level=warning msg="ignore"' '{"Service":"api","State":"running"}' ;;
    *' down --volumes') : ;;
    *) exit 11 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&docker, fs::Permissions::from_mode(0o700)).unwrap();

    // Outdated Compose version reported cleanly by check_prerequisites.
    let driver = ComposeDriver::new(Layout::Standalone, "rust-api")
        .unwrap()
        .with_docker_path(docker.clone());
    let prereqs = driver.check_prerequisites().await.unwrap();
    assert!(!prereqs.met);
    assert!(
        prereqs
            .missing
            .iter()
            .any(|item| item.contains("docker-compose >= 2.24"))
    );

    // SQLite standalone works with a 1-port range AND a digit-leading 63-char slug!
    fs::write(
        config.project_path.join("molecule.rust.json"),
        br#"{"version":1,"database":"@molecule/api-database-sqlite","injected":[]}"#,
    )
    .unwrap();
    config.port_range = Some(port(49200)..=port(49200));
    let long_slug = format!("2026-{}", "a".repeat(58));
    assert_eq!(long_slug.len(), 63);
    let mut env = environment();
    env.slug = Slug::try_from(long_slug).unwrap();
    let urls = driver.up(&env, config).await.unwrap();
    assert_eq!(urls.api.as_deref(), Some("http://localhost:49200"));
    assert!(urls.app.is_none());

    // React driver health check reports "not found" when app container is absent from ps output.
    let react = ComposeDriver::new(Layout::React, "rust-api")
        .unwrap()
        .with_docker_path(docker);
    let health = react.health(&env, config).await.unwrap();
    assert!(!health.healthy);
    assert_eq!(health.api.as_ref().unwrap().status, "running");
    assert_eq!(health.app.as_ref().unwrap().status, "not found");

    driver.down(&env, config).await.unwrap();
}
