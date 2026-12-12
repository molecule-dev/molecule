use std::{num::NonZeroUsize, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use molecule_api::project_archive::{
    CaptureInput, Error, ExternalRecord, ExternalRestore, ExternalStateProvider,
};
use molecule_api_project_archive_external_state_mysql::{DatabaseUrls, MysqlState};
use sqlx::{MySqlPool, mysql::MySqlPoolOptions};
use url::Url;
use uuid::Uuid;

struct Declared(Vec<String>);

#[async_trait]
impl DatabaseUrls for Declared {
    async fn database_urls(&self, project_id: &str) -> Result<Vec<String>, Error> {
        if project_id != "rust-mysql-archive" {
            return Err(Error::InvalidInput);
        }
        Ok(self.0.clone())
    }
}

fn state(urls: Vec<String>) -> MysqlState {
    MysqlState::new(
        Arc::new(Declared(urls)),
        NonZeroUsize::new(4 * 1024 * 1024).unwrap(),
    )
}

#[tokio::test]
async fn mysql_archive_refuses_unowned_and_invalid_restore_records() {
    let temp = tempfile::tempdir().unwrap();
    let capture = state(Vec::new())
        .capture(CaptureInput {
            project_id: "rust-mysql-archive",
            work_dir: temp.path(),
        })
        .await
        .unwrap();
    assert!(capture.parts.is_empty() && capture.records.is_empty());
    let good = "mysql://localhost/rust-mysql-archive".to_owned();
    let record = ExternalRecord {
        kind: "mysql".into(),
        id: "rust-mysql-archive".into(),
        part: None,
        detail: None,
    };
    let reject = |_: &str| panic!("invalid records must never resolve a file");
    for (urls, expected) in [
        (vec![good.clone()], Error::MissingPart),
        (vec![good.clone(), good.clone()], Error::DuplicatePath),
        (
            vec!["mysql://localhost/rust-unrelated".into()],
            Error::InvalidInput,
        ),
        (vec!["mysql://localhost/".into()], Error::InvalidInput),
        (
            vec!["mysql://localhost/rust-mysql-archive?host=unrelated.test".into()],
            Error::InvalidInput,
        ),
    ] {
        let result = state(urls)
            .restore(ExternalRestore {
                project_id: "rust-mysql-archive",
                records: std::slice::from_ref(&record),
                part_path: &reject,
            })
            .await;
        assert_eq!(result, Err(expected));
    }
    let wrong = ExternalRecord {
        part: Some("database/postgresql/rust-mysql-archive.dump".into()),
        ..record
    };
    assert_eq!(
        state(vec![good])
            .restore(ExternalRestore {
                project_id: "rust-mysql-archive",
                records: &[wrong],
                part_path: &reject
            })
            .await,
        Err(Error::InvalidArtifact)
    );
}

#[tokio::test]
#[ignore = "requires an isolated MySQL database and MySQL 8.4 native archive tools"]
async fn mysql_archive_live_preserves_binary_rows_keys_and_stored_programs() {
    let admin_url = std::env::var("MOLECULE_TEST_MYSQL_ADMIN_URL").unwrap();
    let admin = pool(&admin_url).await;
    let db = format!("rust-archive-{}", Uuid::new_v4().simple());
    sql(&admin, &format!("CREATE DATABASE `{db}`")).await;
    let isolated = db.clone();
    let result = tokio::spawn(async move {
        let mut sql_url = Url::parse(&admin_url).unwrap();
        sql_url.set_path(&isolated);
        let pool = pool(sql_url.as_str()).await;
        let mut archive_url = std::env::var("MOLECULE_TEST_MYSQL_ARCHIVE_URL")
            .ok()
            .map_or_else(|| sql_url.clone(), |url| Url::parse(&url).unwrap());
        archive_url.set_path(&isolated);
        let mut provider = state(vec![archive_url.to_string()]);
        if let (Some(dump), Some(restore)) = (
            std::env::var_os("MOLECULE_TEST_MYSQLDUMP"),
            std::env::var_os("MOLECULE_TEST_MYSQL_TOOL"),
        ) {
            provider = provider.with_tools(dump.into(), restore.into()).unwrap();
        }
        exercise(&pool, &provider, &isolated).await;
        pool.close().await;
    })
    .await;
    sql(&admin, &format!("DROP DATABASE `{db}`")).await;
    assert!(result.is_ok(), "isolated MySQL archive contract failed");
}

async fn pool(url: &str) -> MySqlPool {
    let pool = MySqlPoolOptions::new()
        .max_connections(1)
        .connect(url)
        .await;
    assert!(pool.is_ok(), "isolated MySQL connection failed");
    pool.unwrap()
}

async fn sql(pool: &MySqlPool, statement: &str) {
    let result = sqlx::raw_sql(statement).execute(pool).await;
    assert!(result.is_ok(), "MySQL fixture SQL failed");
}

async fn exercise(pool: &MySqlPool, provider: &MysqlState, database: &str) {
    sql(pool,"CREATE TABLE notes (id BIGINT AUTO_INCREMENT PRIMARY KEY, note VARCHAR(40) NOT NULL, payload BLOB NOT NULL) ENGINE=InnoDB").await;
    sql(pool,"CREATE TABLE events (note_id BIGINT NOT NULL, label VARCHAR(40) NOT NULL, FOREIGN KEY (note_id) REFERENCES notes(id)) ENGINE=InnoDB").await;
    sql(
        pool,
        "CREATE TRIGGER rust_trim BEFORE INSERT ON notes FOR EACH ROW SET NEW.note=TRIM(NEW.note)",
    )
    .await;
    sql(
        pool,
        "CREATE FUNCTION rust_summary() RETURNS VARCHAR(20) DETERMINISTIC RETURN 'rust-preserved'",
    )
    .await;
    sql(pool,"CREATE EVENT rust_record ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE DO SELECT 1").await;
    sql(pool,"INSERT INTO notes(note,payload) VALUES (' rust-first ',x'00FF10'); INSERT INTO events VALUES (1,'rust-original')").await;
    let temp = tempfile::tempdir().unwrap();
    let archive = provider
        .capture(CaptureInput {
            project_id: "rust-mysql-archive",
            work_dir: temp.path(),
        })
        .await
        .unwrap();
    assert_eq!(archive.parts.len(), 1);
    let part = &archive.parts[0];
    assert_eq!(part.path, format!("database/mysql/{database}.sql"));
    assert_eq!(part.meta.as_ref().unwrap()["database"], database);
    let location: PathBuf = temp.path().join("rust-archive.sql");
    let resolve = |name: &str| {
        if name == part.path {
            Ok(location.clone())
        } else {
            Err(Error::MissingPart)
        }
    };
    let input = || ExternalRestore {
        project_id: "rust-mysql-archive",
        records: &archive.records,
        part_path: &resolve,
    };
    sql(pool, "UPDATE notes SET note='rust-mutated' WHERE id=1").await;
    std::fs::write(&location, b"-- MySQL dump truncated\nDELETE FROM notes;\n").unwrap();
    assert_eq!(provider.restore(input()).await, Err(Error::InvalidArtifact));
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT note FROM notes WHERE id=1")
            .fetch_one(pool)
            .await
            .unwrap(),
        "rust-mutated"
    );
    sql(
        pool,
        "DROP FUNCTION rust_summary; DROP EVENT rust_record; DROP TRIGGER rust_trim",
    )
    .await;
    std::fs::write(&location, &part.content).unwrap();
    provider.restore(input()).await.unwrap();
    let row: (String, Vec<u8>, String) =
        sqlx::query_as("SELECT note,payload,label FROM notes JOIN events ON note_id=id")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(
        row,
        (
            "rust-first".into(),
            vec![0, 255, 16],
            "rust-original".into()
        )
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT rust_summary()")
            .fetch_one(pool)
            .await
            .unwrap(),
        "rust-preserved"
    );
    sql(
        pool,
        "INSERT INTO notes(note,payload) VALUES (' rust-second ',x'01')",
    )
    .await;
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT note FROM notes WHERE id=2")
            .fetch_one(pool)
            .await
            .unwrap(),
        "rust-second"
    );
    assert!(
        sqlx::query("INSERT INTO events VALUES (300,'rust-invalid')")
            .execute(pool)
            .await
            .is_err()
    );
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT COUNT(*) FROM information_schema.events WHERE event_schema=DATABASE() AND event_name='rust_record'").fetch_one(pool).await.unwrap(),1);
}

#[cfg(unix)]
#[tokio::test]
async fn mysql_archive_captures_and_restores_via_stub_tools_without_leaking_credentials() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let dump_log = temp.path().join("dump.log");
    let restore_log = temp.path().join("restore.log");
    let restored_sql = temp.path().join("restored.sql");
    let stub_dump = temp.path().join("stub-mysqldump");
    let stub_restore = temp.path().join("stub-mysql");

    // Stub mysqldump records argv & MYSQL_PWD (never in argv) and emits MariaDB-compatible dump.
    std::fs::write(
        &stub_dump,
        format!(
            "#!/bin/sh\nprintf 'PWD=%s\\n' \"${{MYSQL_PWD-UNSET}}\" > \"{}\"\nprintf '%s\\n' \"$@\" >> \"{}\"\nprintf '/*!999999\\- enable the sandbox mode */\\n-- MariaDB dump 10.19\\nSELECT 1;\\n-- Dump completed on 2026-12-11 10:00:00\\n'\n",
            dump_log.display(),
            dump_log.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&stub_dump, std::fs::Permissions::from_mode(0o700)).unwrap();

    // Stub mysql records argv, MYSQL_PWD, and stdin.
    std::fs::write(
        &stub_restore,
        format!(
            "#!/bin/sh\nprintf 'PWD=%s\\n' \"${{MYSQL_PWD-UNSET}}\" > \"{}\"\nprintf '%s\\n' \"$@\" >> \"{}\"\ncat > \"{}\"\n",
            restore_log.display(),
            restore_log.display(),
            restored_sql.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&stub_restore, std::fs::Permissions::from_mode(0o700)).unwrap();

    // Relative tool paths are rejected.
    assert!(
        state(vec![])
            .with_tools(PathBuf::from("mysqldump"), stub_restore.clone())
            .is_err()
    );

    // Capture with percent-encoded credentials, IPv6 host, explicit port, ssl-mode, and leading-dash DB name.
    let provider = state(vec![
        "mysql://app%20user:s3cr%40t@[::1]:3307/-dash-db?ssl-mode=verify-ca".to_owned(),
    ])
    .with_tools(stub_dump.clone(), stub_restore.clone())
    .unwrap();

    let captured = provider
        .capture(CaptureInput {
            project_id: "rust-mysql-archive",
            work_dir: temp.path(),
        })
        .await
        .unwrap();
    assert_eq!(captured.parts.len(), 1);
    assert_eq!(captured.records.len(), 1);
    assert_eq!(captured.parts[0].path, "database/mysql/-dash-db.sql");
    assert_eq!(captured.parts[0].kind.as_deref(), Some("database"));
    assert_eq!(captured.parts[0].mode, Some(0o600));
    let meta = captured.parts[0].meta.as_ref().unwrap();
    assert_eq!(meta["engine"], "mysql");
    assert_eq!(meta["database"], "-dash-db");

    let dump_recorded = std::fs::read_to_string(&dump_log).unwrap();
    assert!(dump_recorded.contains("PWD=s3cr@t\n"));
    assert!(!dump_recorded.contains("--password"));
    assert!(dump_recorded.contains("--host=::1\n"));
    assert!(dump_recorded.contains("--port=3307\n"));
    assert!(dump_recorded.contains("--user=app user\n"));
    assert!(dump_recorded.contains("--ssl-mode=VERIFY_CA\n"));
    assert!(dump_recorded.contains("--single-transaction\n"));
    assert!(dump_recorded.contains("--routines\n"));
    assert!(dump_recorded.contains("--triggers\n"));
    assert!(dump_recorded.contains("--events\n"));
    assert!(dump_recorded.contains("--no-tablespaces\n"));
    assert!(dump_recorded.ends_with("--\n-dash-db\n"));

    // Restore round-trip streams exact dump into stub mysql.
    let dump_file = temp.path().join("part.sql");
    std::fs::write(&dump_file, &captured.parts[0].content).unwrap();
    let resolve = |name: &str| {
        assert_eq!(name, "database/mysql/-dash-db.sql");
        Ok(dump_file.clone())
    };
    provider
        .restore(ExternalRestore {
            project_id: "rust-mysql-archive",
            records: &captured.records,
            part_path: &resolve,
        })
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(&restored_sql).unwrap(),
        captured.parts[0].content
    );
    let restore_recorded = std::fs::read_to_string(&restore_log).unwrap();
    assert!(restore_recorded.contains("PWD=s3cr@t\n"));
    assert!(restore_recorded.ends_with("--\n-dash-db\n"));

    // Empty password (`user:@host`) must NOT set MYSQL_PWD.
    let empty_pw = state(vec!["mysql://user:@127.0.0.1/empty_pw".to_owned()])
        .with_tools(stub_dump.clone(), stub_restore.clone())
        .unwrap();
    empty_pw
        .capture(CaptureInput {
            project_id: "rust-mysql-archive",
            work_dir: temp.path(),
        })
        .await
        .unwrap();
    assert!(
        std::fs::read_to_string(&dump_log)
            .unwrap()
            .starts_with("PWD=UNSET\n")
    );

    // Reject relative part_path, symlinked part file, wrong record kind, duplicate record id, and truncated dump.
    let rel_resolve = |_: &str| Ok(PathBuf::from("relative.sql"));
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-mysql-archive",
                records: &captured.records,
                part_path: &rel_resolve,
            })
            .await,
        Err(Error::UnsafePath)
    );

    let link_path = temp.path().join("link.sql");
    std::os::unix::fs::symlink(&dump_file, &link_path).unwrap();
    let link_resolve = |_: &str| Ok(link_path.clone());
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-mysql-archive",
                records: &captured.records,
                part_path: &link_resolve,
            })
            .await,
        Err(Error::UnsafePath)
    );

    let dup_records = vec![captured.records[0].clone(), captured.records[0].clone()];
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-mysql-archive",
                records: &dup_records,
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidInput)
    );

    let mut bad_kind = captured.records[0].clone();
    bad_kind.kind = "postgresql".into();
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-mysql-archive",
                records: &[bad_kind],
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidInput)
    );

    // Truncated dump file rejected before replaying.
    std::fs::write(&dump_file, b"-- MySQL dump 10.13\nSELECT 1;\n").unwrap();
    assert_eq!(
        provider
            .restore(ExternalRestore {
                project_id: "rust-mysql-archive",
                records: &captured.records,
                part_path: &resolve,
            })
            .await,
        Err(Error::InvalidArtifact)
    );

    // Signalled dump tool and 0-byte dump rejected on capture.
    let bad_dump = temp.path().join("bad-mysqldump");
    std::fs::write(&bad_dump, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&bad_dump, std::fs::Permissions::from_mode(0o700)).unwrap();
    let zero_provider = state(vec!["mysql://127.0.0.1/app".to_owned()])
        .with_tools(bad_dump, stub_restore)
        .unwrap();
    assert_eq!(
        zero_provider
            .capture(CaptureInput {
                project_id: "rust-mysql-archive",
                work_dir: temp.path(),
            })
            .await
            .err(),
        Some(Error::InvalidArtifact)
    );
}
