use std::fs;
use std::num::NonZeroU16;
use std::process::Command;

use molecule_api::staging::{Environment, Kind, Slug, StagingError};
use molecule_api_staging_docker_compose::{
    API_DOCKERFILE, APP_DOCKERFILE, ComposeOptions, REQUIRED_COMPOSE_VERSION, Version,
    fallback_port, generate_compose, parse_compose_version, parse_service_status,
};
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
    options.app_port = None;
    let standalone = generate_compose(&env, &options).unwrap();
    assert!(standalone["services"].get("app").is_none());
    options.app_port = Some(options.api_port);
    assert_eq!(
        generate_compose(&env, &options),
        Err(StagingError::InvalidConfiguration)
    );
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
        let document = generate_compose(&env, &options).unwrap();
        fs::write(&compose, serde_json::to_vec_pretty(&document).unwrap()).unwrap();
        let result = Command::new("docker")
            .args(["compose", "-f"])
            .arg(&compose)
            .args(["config", "--quiet"])
            .current_dir(&root)
            .env("MOLECULE_STAGING_DB_PASSWORD", "rust-compose-fixture")
            .env(
                "MOLECULE_SESSION_KEY",
                "rust-compose-test-key-length-is-over-32",
            )
            .output();
        if !result.is_ok_and(|output| output.status.success()) {
            fs::remove_dir_all(&root).unwrap();
            panic!("the local Docker Compose CLI could not validate the plan");
        }
    }
    fs::remove_dir_all(root).unwrap();
}
