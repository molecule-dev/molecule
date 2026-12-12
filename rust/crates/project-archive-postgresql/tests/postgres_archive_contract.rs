use std::{num::NonZeroUsize, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalRecord, ExternalRestore, ExternalStateProvider,
};
use molecule_api_project_archive_external_state_postgresql::{
    DatabaseUrls, PostgresState, parse_connection,
};
use sqlx::{PgPool, postgres::PgPoolOptions};
use url::Url;
use uuid::Uuid;

struct Declared(Vec<String>);

#[async_trait]
impl DatabaseUrls for Declared {
    async fn database_urls(&self, project_id: &str) -> Result<Vec<String>, Error> {
        if project_id != "rust-archive" {
            return Err(Error::InvalidInput);
        }
        Ok(self.0.clone())
    }
}

fn provider(urls: Vec<String>) -> PostgresState {
    PostgresState::new(
        Arc::new(Declared(urls)),
        NonZeroUsize::new(4 * 1024 * 1024).unwrap(),
    )
}

#[tokio::test]
async fn postgres_archive_validates_scope_and_every_record_before_restore() {
    let directory = tempfile::tempdir().unwrap();
    let capture = CaptureInput {
        project_id: "rust-archive",
        work_dir: directory.path(),
    };
    let empty = provider(Vec::new()).capture(capture).await.unwrap();
    assert!(empty.parts.is_empty() && empty.records.is_empty());
    let url = "postgres://localhost/rust-archive".to_owned();
    let record = ExternalRecord {
        kind: "postgresql".into(),
        id: "rust-archive".into(),
        part: None,
        detail: None,
    };
    let never_resolve = |_: &str| panic!("invalid archive may not resolve a file");
    for (state, expected) in [
        (
            provider(vec![url.clone(), url.clone()]),
            Error::DuplicatePath,
        ),
        (provider(vec![url.clone()]), Error::MissingPart),
        (
            provider(vec!["postgres://localhost/rust-other".into()]),
            Error::InvalidInput,
        ),
        (
            provider(vec!["postgres://localhost/".into()]),
            Error::InvalidInput,
        ),
        (
            provider(vec![
                "postgres://localhost/rust-archive?host=unrelated.test".into(),
            ]),
            Error::InvalidInput,
        ),
    ] {
        let result = state
            .restore(ExternalRestore {
                project_id: "rust-archive",
                records: std::slice::from_ref(&record),
                part_path: &never_resolve,
            })
            .await;
        assert_eq!(result, Err(expected));
    }
    let wrong = ExternalRecord {
        part: Some("database/postgresql/rust-unrelated.dump".into()),
        ..record
    };
    let result = provider(vec![url])
        .restore(ExternalRestore {
            project_id: "rust-archive",
            records: &[wrong],
            part_path: &never_resolve,
        })
        .await;
    assert_eq!(result, Err(Error::InvalidArtifact));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and PostgreSQL client archive tools"]
async fn postgres_archive_live_preserves_schema_identity_foreign_keys_and_binary_rows() {
    let admin_url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    let admin = pool(&admin_url).await;
    let db = format!("rust-archive-{}", Uuid::new_v4().simple());
    let create = format!(r#"CREATE DATABASE "{db}""#);
    assert!(sqlx::raw_sql(&create).execute(&admin).await.is_ok());
    let isolated = db.clone();
    let result = tokio::spawn(async move {
        let mut sql_url = Url::parse(&admin_url).unwrap();
        sql_url.set_path(&isolated);
        let db_pool = pool(sql_url.as_str()).await;
        let mut archive_url = std::env::var("MOLECULE_TEST_PG_ARCHIVE_URL")
            .ok()
            .map_or_else(|| sql_url.clone(), |raw| Url::parse(&raw).unwrap());
        archive_url.set_path(&isolated);
        let mut state = provider(vec![archive_url.to_string()]);
        if let (Some(dump), Some(restore)) = (
            std::env::var_os("MOLECULE_TEST_PG_DUMP"),
            std::env::var_os("MOLECULE_TEST_PG_RESTORE"),
        ) {
            state = state.with_tools(dump.into(), restore.into()).unwrap();
        }
        exercise(&db_pool, &isolated, &state).await;
        db_pool.close().await;
    });
    let outcome = result.await;
    let teardown = format!(r#"DROP DATABASE "{db}" WITH (FORCE)"#);
    assert!(sqlx::raw_sql(&teardown).execute(&admin).await.is_ok());
    assert!(
        outcome.is_ok(),
        "isolated PostgreSQL archive contract failed"
    );
}

async fn pool(url: &str) -> PgPool {
    let result = PgPoolOptions::new().max_connections(1).connect(url).await;
    assert!(result.is_ok(), "isolated database connection failed");
    result.unwrap()
}

async fn exercise(pool: &PgPool, database: &str, state: &PostgresState) {
    let schema = r#"
        CREATE TYPE note_state AS ENUM ('open', 'closed');
        CREATE TABLE notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, state note_state NOT NULL DEFAULT 'open', payload bytea NOT NULL);
        CREATE TABLE events (note_id bigint NOT NULL REFERENCES notes(id), labels text[] NOT NULL);
        INSERT INTO notes(name, payload) VALUES ('rust-notes', '\x00ff10');
        INSERT INTO events(note_id, labels) VALUES (1, ARRAY['rust-initial', 'rust-replayed']);
    "#;
    assert!(sqlx::raw_sql(schema).execute(pool).await.is_ok());
    let directory = tempfile::tempdir().unwrap();
    let archive = state
        .capture(CaptureInput {
            project_id: "rust-archive",
            work_dir: directory.path(),
        })
        .await
        .unwrap();
    assert_eq!(archive.parts.len(), 1);
    let part = &archive.parts[0];
    assert!(part.content.starts_with(b"PGDMP"));
    assert_eq!(part.path, format!("database/postgresql/{database}.dump"));
    assert_eq!(part.meta.as_ref().unwrap()["engine"], "postgresql");
    assert_eq!(part.meta.as_ref().unwrap()["database"], database);
    let path: PathBuf = directory.path().join("rust-payload.dump");
    let resolve = |name: &str| {
        (name == part.path)
            .then(|| path.clone())
            .ok_or(Error::MissingPart)
    };
    let input = || ExternalRestore {
        project_id: "rust-archive",
        records: archive.records.as_slice(),
        part_path: &resolve,
    };
    assert!(
        sqlx::query("UPDATE notes SET name = 'rust-changed'")
            .execute(pool)
            .await
            .is_ok()
    );
    std::fs::write(&path, b"rust-invalid-dump").unwrap();
    assert_eq!(state.restore(input()).await, Err(Error::InvalidArtifact));
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT name FROM notes")
            .fetch_one(pool)
            .await
            .unwrap(),
        "rust-changed"
    );
    std::fs::write(&path, &part.content).unwrap();
    state.restore(input()).await.unwrap();
    let row: (String, String, Vec<u8>, Vec<String>) = sqlx::query_as(
        "SELECT name, state::text, payload, labels FROM notes JOIN events ON note_id = id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        row,
        (
            "rust-notes".into(),
            "open".into(),
            vec![0, 255, 16],
            vec!["rust-initial".into(), "rust-replayed".into()]
        )
    );
    let new_id: i64 =
        sqlx::query_scalar("INSERT INTO notes(name,payload) VALUES ('rust-new', '') RETURNING id")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(new_id, 2);
    assert!(
        sqlx::query("INSERT INTO events(note_id, labels) VALUES (100, ARRAY['rust-invalid'])")
            .execute(pool)
            .await
            .is_err()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn postgres_archive_stub_verifies_capture_restore_env_escaping_and_errors() {
    use std::os::unix::fs::PermissionsExt;

    // 1. parse_connection URL handling, empty password omission, sslmode, IPv6, and redacted Debug.
    let parsed =
        parse_connection("postgresql://alice:s3cr3t@[::1]:5433/app%20db?sslmode=verify-full")
            .unwrap();
    assert_eq!(parsed.database(), "app db");
    assert_eq!(parsed.host(), Some("::1"));
    assert_eq!(parsed.port(), Some(5433));
    assert_eq!(parsed.user(), Some("alice"));
    assert!(parsed.has_password());
    assert_eq!(parsed.ssl_mode(), Some("verify-full"));
    let debug = format!("{parsed:?}");
    assert!(!debug.contains("s3cr3t"));
    assert!(debug.contains("[REDACTED]"));

    let empty_pw = parse_connection("postgres://alice:@localhost/main").unwrap();
    assert!(!empty_pw.has_password());

    for invalid in [
        "mysql://localhost/db",
        "postgres://localhost/db#frag",
        "postgres://host1,host2/db",
        "postgres://localhost/db?sslmode=bogus",
        "postgres://localhost/db?sslmode=require&sslmode=disable",
        "postgres://localhost/bad%00db",
    ] {
        assert_eq!(
            parse_connection(invalid),
            Err(Error::InvalidInput),
            "{invalid}"
        );
    }

    // 2. Stub pg_dump and pg_restore binaries in a temp dir.
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("pg.log");
    let dump_bin = dir.path().join("pg_dump");
    let restore_bin = dir.path().join("pg_restore");

    let dump_script = format!(
        "#!/bin/sh\n\
         printf '%s\\n' \"DUMP_ARGS:$*\" >> \"{log}\"\n\
         printf '%s\\n' \"DUMP_ENV:DB=$PGDATABASE|HOST=$PGHOST|PORT=$PGPORT|USER=$PGUSER|PW=${{PGPASSWORD+set}}|SSL=$PGSSLMODE\" >> \"{log}\"\n\
         if [ \"$PGDATABASE\" = \"empty_db\" ]; then\n\
           printf 'PGDMP'\n\
         elif [ \"$PGDATABASE\" = \"bad_magic\" ]; then\n\
           printf 'NOTPGDMP'\n\
         elif [ \"$PGDATABASE\" = \"huge_db\" ]; then\n\
           printf 'PGDMP0123456789abcdef0123456789abcdef'\n\
         else\n\
           printf 'PGDMP-valid-payload-%s' \"$PGDATABASE\"\n\
         fi\n",
        log = log_path.display(),
    );
    let restore_script = format!(
        "#!/bin/sh\n\
         printf '%s\\n' \"RESTORE_ARGS:$*\" >> \"{log}\"\n\
         printf '%s\\n' \"RESTORE_ENV:DB=$PGDATABASE|HOST=$PGHOST|PORT=$PGPORT|USER=$PGUSER|PW=${{PGPASSWORD+set}}|SSL=$PGSSLMODE\" >> \"{log}\"\n\
         BODY=$(cat)\n\
         case \"$1\" in\n\
           --list)\n\
             case \"$BODY\" in\n\
               *corrupt*) exit 1 ;;\n\
               *) exit 0 ;;\n\
             esac\n\
             ;;\n\
           *)\n\
             printf '%s\\n' \"RESTORED:$PGDATABASE\" >> \"{log}\"\n\
             exit 0\n\
             ;;\n\
         esac\n",
        log = log_path.display(),
    );
    for (path, body) in [(&dump_bin, dump_script), (&restore_bin, restore_script)] {
        std::fs::write(path, body).unwrap();
        let mut perms = std::fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms).unwrap();
    }

    // Relative tool paths are rejected.
    assert!(
        provider(Vec::new())
            .with_tools("pg_dump".into(), restore_bin.clone())
            .is_err()
    );

    // 3. Full capture verifies argv, single-quote/backslash DB name escaping, env, and metadata.
    let db_name = "o'reilly\\db";
    let encoded_db = "o'reilly%5Cdb";
    let state = PostgresState::new(
        Arc::new(Declared(vec![format!(
            "postgres://bob:@127.0.0.1:5439/{encoded_db}?sslmode=require"
        )])),
        NonZeroUsize::new(1024).unwrap(),
    )
    .with_tools(dump_bin.clone(), restore_bin.clone())
    .unwrap();
    let captured = state
        .capture(CaptureInput {
            project_id: "rust-archive",
            work_dir: dir.path(),
        })
        .await
        .unwrap();
    assert_eq!(captured.parts.len(), 1);
    assert_eq!(captured.parts[0].mode, Some(0o600));
    assert_eq!(captured.parts[0].kind.as_deref(), Some("database"));
    assert_eq!(
        captured.parts[0].path,
        "database/postgresql/o'reilly%5Cdb.dump"
    );
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(log.contains(
        "DUMP_ARGS:--format=custom --no-owner --no-privileges --no-password --dbname dbname='o\\'reilly\\\\db'"
    ));
    // Empty password in URL omits PGPASSWORD completely!
    assert!(
        log.contains("DUMP_ENV:DB=o'reilly\\db|HOST=127.0.0.1|PORT=5439|USER=bob|PW=|SSL=require")
    );

    // 4. Truncated/bad-magic/oversize dumps fail cleanly with InvalidArtifact / SizeLimit.
    for (db, expected) in [
        ("empty_db", Error::InvalidArtifact),
        ("bad_magic", Error::InvalidArtifact),
        ("huge_db", Error::SizeLimit),
    ] {
        let bad_state = PostgresState::new(
            Arc::new(Declared(vec![format!("postgres://localhost/{db}")])),
            NonZeroUsize::new(16).unwrap(),
        )
        .with_tools(dump_bin.clone(), restore_bin.clone())
        .unwrap();
        assert_eq!(
            bad_state
                .capture(CaptureInput {
                    project_id: "rust-archive",
                    work_dir: dir.path(),
                })
                .await
                .err(),
            Some(expected),
            "{db}"
        );
    }

    // 5. Restore: multi-DB atomic pre-validation ensures corrupt 2nd archive aborts before 1st restores!
    let multi = PostgresState::new(
        Arc::new(Declared(vec![
            "postgres://alice:pw@127.0.0.1:5432/db_one".to_owned(),
            "postgres://alice:pw@127.0.0.1:5432/db_two".to_owned(),
        ])),
        NonZeroUsize::new(1024).unwrap(),
    )
    .with_tools(dump_bin.clone(), restore_bin.clone())
    .unwrap();
    let one_file = dir.path().join("one.dump");
    let two_file = dir.path().join("two.dump");
    std::fs::write(&one_file, b"PGDMP-valid-one").unwrap();
    std::fs::write(&two_file, b"PGDMP-corrupt-two").unwrap();
    let records = vec![
        ExternalRecord {
            kind: "postgresql".into(),
            id: "db_one".into(),
            part: Some("database/postgresql/db_one.dump".into()),
            detail: None,
        },
        ExternalRecord {
            kind: "postgresql".into(),
            id: "db_two".into(),
            part: Some("database/postgresql/db_two.dump".into()),
            detail: None,
        },
    ];
    let resolve = |name: &str| match name {
        "database/postgresql/db_one.dump" => Ok(one_file.clone()),
        "database/postgresql/db_two.dump" => Ok(two_file.clone()),
        _ => Err(Error::MissingPart),
    };
    std::fs::write(&log_path, "").unwrap();
    assert_eq!(
        multi
            .restore(ExternalRestore {
                project_id: "rust-archive",
                records: &records,
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidArtifact)
    );
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(!log.contains("RESTORED:db_one"));

    // Fix 2nd dump -> both validate and restore with expected flags & PGPASSWORD set.
    std::fs::write(&two_file, b"PGDMP-valid-two").unwrap();
    std::fs::write(&log_path, "").unwrap();
    multi
        .restore(ExternalRestore {
            project_id: "rust-archive",
            records: &records,
            part_path: &resolve,
        })
        .await
        .unwrap();
    let log = std::fs::read_to_string(&log_path).unwrap();
    assert!(log.contains("RESTORE_ARGS:--clean --if-exists --no-owner --no-privileges --no-password --single-transaction --exit-on-error --dbname dbname='db_one'"));
    assert!(log.contains("PW=set"));
    assert!(log.contains("RESTORED:db_one"));
    assert!(log.contains("RESTORED:db_two"));

    // 6. Missing pg_restore binary returns Error::Unavailable (not Error::InvalidArtifact!).
    let missing_restore = PostgresState::new(
        Arc::new(Declared(vec!["postgres://localhost/db_one".to_owned()])),
        NonZeroUsize::new(1024).unwrap(),
    )
    .with_tools(dump_bin.clone(), dir.path().join("no-such-pg_restore"))
    .unwrap();
    assert_eq!(
        missing_restore
            .restore(ExternalRestore {
                project_id: "rust-archive",
                records: &records[..1],
                part_path: &resolve,
            })
            .await,
        Err(Error::Unavailable)
    );

    // 7. Symlink and relative path are rejected with UnsafePath.
    let link_file = dir.path().join("link.dump");
    std::os::unix::fs::symlink(&one_file, &link_file).unwrap();
    let resolve_link = |_: &str| Ok(link_file.clone());
    assert_eq!(
        multi
            .restore(ExternalRestore {
                project_id: "rust-archive",
                records: &records[..1],
                part_path: &resolve_link,
            })
            .await,
        Err(Error::UnsafePath)
    );
    let resolve_rel = |_: &str| Ok(PathBuf::from("relative.dump"));
    assert_eq!(
        multi
            .restore(ExternalRestore {
                project_id: "rust-archive",
                records: &records[..1],
                part_path: &resolve_rel,
            })
            .await,
        Err(Error::UnsafePath)
    );
    assert_eq!(db_name, "o'reilly\\db");
}
