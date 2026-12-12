use std::{path::Path, process::Command};

use molecule_api::permissions::{
    Context, CreateRole, Permission, PermissionError, PermissionsProvider,
};
use molecule_api_permissions_casbin::{Casbin, Options};
use serde_json::{Value, json};

const RBAC_MODEL: &str = "[request_definition]\nr = sub, act, obj\n\n[policy_definition]\np = sub, act, obj\n\n[role_definition]\ng = _, _\n\n[policy_effect]\ne = some(where (p.eft == allow))\n\n[matchers]\nm = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act\n";

#[tokio::test]
async fn casbin_roles_grant_revoke_and_remove_duplicate_permissions_by_id() {
    let provider = Casbin::new(Options::default()).await.unwrap();
    let role = provider
        .create_role(CreateRole {
            name: "rust-writer".into(),
            description: Some("Writer".into()),
            permissions: vec![permission("rust-first"), permission("rust-second")],
        })
        .await
        .unwrap();
    assert_eq!(role.id, "role-1");
    assert!(!allowed(&provider).await);
    provider
        .assign("rust-user", &role.name, None)
        .await
        .unwrap();
    assert_eq!(
        provider.get_roles("rust-user").await.unwrap(),
        vec![role.clone()]
    );
    assert!(allowed(&provider).await);

    provider
        .remove_permission(&role.name, "rust-first")
        .await
        .unwrap();
    assert!(allowed(&provider).await);
    provider
        .remove_permission(&role.name, "rust-second")
        .await
        .unwrap();
    assert!(!allowed(&provider).await);
    provider
        .add_permission(&role.name, permission(""))
        .await
        .unwrap();
    assert!(
        provider.get_permissions(&role.name).await.unwrap()[0]
            .id
            .starts_with("perm-")
    );
    assert!(allowed(&provider).await);
    provider
        .revoke("rust-user", &role.name, None)
        .await
        .unwrap();
    assert!(!allowed(&provider).await);

    provider
        .assign("rust-user", &role.name, None)
        .await
        .unwrap();
    provider.delete_role(&role.id).await.unwrap();
    assert!(!allowed(&provider).await);
    assert!(provider.get_roles("rust-user").await.unwrap().is_empty());
    assert!(
        provider
            .get_permissions(&role.name)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn casbin_refuses_conditional_grants_before_a_batch_changes_policy() {
    let provider = Casbin::new(Options::default()).await.unwrap();
    let role = "rust-writer";
    provider.assign("rust-user", role, None).await.unwrap();
    let mut conditional = permission("rust-conditional");
    conditional.conditions = json!({"workspace": "rust-workspace"}).as_object().cloned();
    assert_eq!(
        provider
            .create_role(CreateRole {
                name: role.into(),
                description: None,
                permissions: vec![permission("rust-unconditional"), conditional.clone()],
            })
            .await,
        Err(PermissionError::UnsupportedConditions)
    );
    assert!(!allowed(&provider).await);
    assert!(provider.get_permissions(role).await.unwrap().is_empty());
    assert_eq!(
        provider.add_permission(role, conditional).await,
        Err(PermissionError::UnsupportedConditions)
    );
    assert_eq!(
        provider
            .assign("rust-other", role, Some("rust-workspace"))
            .await,
        Err(PermissionError::UnsupportedConditions)
    );
    assert!(provider.get_roles("rust-other").await.unwrap().is_empty());
    assert_eq!(
        provider
            .revoke("rust-user", role, Some("rust-workspace"))
            .await,
        Err(PermissionError::UnsupportedConditions)
    );
    assert_eq!(provider.get_roles("rust-user").await.unwrap()[0].name, role);
}

#[tokio::test]
async fn casbin_reads_existing_named_roles_from_an_explicit_file_adapter() {
    let directory = tempfile::tempdir().unwrap();
    let policy = directory.path().join("rust-policy.csv");
    std::fs::write(
        &policy,
        "p, rust-writer, edit, rust-document\ng, rust-user, rust-writer\n",
    )
    .unwrap();
    let provider = Casbin::new(Options {
        policy_path: Some(policy),
        ..Options::default()
    })
    .await
    .unwrap();
    assert!(allowed(&provider).await);
    assert_eq!(
        provider.get_roles("rust-user").await.unwrap()[0].id,
        "rust-writer"
    );
    assert_eq!(
        provider.get_permissions("rust-writer").await.unwrap(),
        vec![permission("policy-0")]
    );
    assert!(
        !provider
            .can(
                "rust-user",
                "edit",
                "rust-other-document",
                Context::default()
            )
            .await
            .unwrap()
    );
}

#[tokio::test]
#[ignore = "requires the pinned published Casbin package"]
async fn casbin_matches_published_role_lifecycle_and_file_model_precedence() {
    let module = std::env::var_os("MOLECULE_TEST_CASBIN_JS_MODULE").unwrap();
    let directory = tempfile::tempdir().unwrap();
    let policy_path = directory.path().join("rust-policy.csv");
    let model_path = directory.path().join("rust-unused-model.conf");
    let policy = "p, rust-file-writer, edit, rust-document\ng, rust-file-user, rust-file-writer\n";
    std::fs::write(&policy_path, policy).unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/casbin-reference.mjs");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(fixture)
        .arg(module)
        .arg(&policy_path)
        .arg(&model_path)
        .arg(RBAC_MODEL)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published Casbin comparison failed"
    );
    let expected: Value = serde_json::from_slice(&output.stdout).unwrap();
    let provider = Casbin::new(Options::default()).await.unwrap();
    let role = provider
        .create_role(CreateRole {
            name: "rust-writer".to_owned(),
            description: Some("Rust writer".to_owned()),
            permissions: vec![permission("rust-edit")],
        })
        .await
        .unwrap();
    assert_eq!(json!(role), expected["created"]);
    assert_eq!(json!(allowed(&provider).await), expected["initial"]);
    provider
        .assign("rust-user", &role.name, None)
        .await
        .unwrap();
    assert_eq!(
        json!(provider.get_roles("rust-user").await.unwrap()),
        expected["assigned"]
    );
    assert_eq!(json!(allowed(&provider).await), expected["allowed"]);
    let other = provider
        .can(
            "rust-user",
            "edit",
            "rust-other-document",
            Context::default(),
        )
        .await
        .unwrap();
    assert_eq!(json!(other), expected["other"]);
    provider
        .add_permission(
            &role.name,
            Permission {
                action: "read".to_owned(),
                ..permission("rust-read")
            },
        )
        .await
        .unwrap();
    assert_eq!(
        json!(provider.get_permissions(&role.name).await.unwrap()),
        expected["added"]
    );
    let read = || provider.can("rust-user", "read", "rust-document", Context::default());
    assert_eq!(json!(read().await.unwrap()), expected["canRead"]);
    provider
        .remove_permission(&role.name, "rust-read")
        .await
        .unwrap();
    assert_eq!(
        json!(provider.get_permissions(&role.name).await.unwrap()),
        expected["removed"]
    );
    assert_eq!(json!(read().await.unwrap()), expected["noRead"]);
    provider
        .revoke("rust-user", &role.name, None)
        .await
        .unwrap();
    assert_eq!(json!(allowed(&provider).await), expected["revoked"]);
    provider
        .assign("rust-user", &role.name, None)
        .await
        .unwrap();
    provider.delete_role(&role.id).await.unwrap();
    assert_eq!(
        json!(provider.get_roles("rust-user").await.unwrap()),
        expected["deleted"]
    );

    let options = || Options {
        model_path: Some(model_path.clone()),
        model_text: Some(RBAC_MODEL.to_owned()),
        policy_path: Some(policy_path.clone()),
    };
    let file = Casbin::new(options()).await.unwrap();
    assert_eq!(
        json!(file.get_permissions("rust-file-writer").await.unwrap()),
        expected["loaded"]
    );
    assert!(
        file.can(
            "rust-file-user",
            "edit",
            "rust-document",
            Context::default()
        )
        .await
        .unwrap()
    );
    file.assign("rust-file-other", "rust-file-writer", None)
        .await
        .unwrap();
    assert!(
        file.can(
            "rust-file-other",
            "edit",
            "rust-document",
            Context::default()
        )
        .await
        .unwrap()
    );
    assert_eq!(std::fs::read_to_string(&policy_path).unwrap(), policy);
    let reopened = Casbin::new(options()).await.unwrap();
    assert!(
        reopened
            .can(
                "rust-file-user",
                "edit",
                "rust-document",
                Context::default()
            )
            .await
            .unwrap()
    );
    assert!(
        !reopened
            .can(
                "rust-file-other",
                "edit",
                "rust-document",
                Context::default()
            )
            .await
            .unwrap()
    );
}

fn permission(id: &str) -> Permission {
    Permission {
        id: id.into(),
        action: "edit".into(),
        resource: "rust-document".into(),
        conditions: None,
    }
}

async fn allowed(provider: &Casbin) -> bool {
    provider
        .can("rust-user", "edit", "rust-document", Context::default())
        .await
        .unwrap()
}

#[tokio::test]
async fn casbin_model_precedence_no_autosave_custom_adapter_and_edge_cases() {
    use casbin::{Adapter, Filter, MemoryAdapter, Model};
    use molecule_api_permissions_casbin::DEFAULT_MODEL;
    use serde_json::Map;

    assert!(DEFAULT_MODEL.contains("[request_definition]"));

    // 1. model_text takes precedence over model_path (even when model_path does not exist),
    //    and policy_path has auto_save disabled so runtime mutations do not overwrite the CSV file.
    let dir = tempfile::tempdir().unwrap();
    let policy_path = dir.path().join("policy.csv");
    let missing_model_path = dir.path().join("does-not-exist.conf");
    let initial_csv = "p, file-editor, edit, doc-1\ng, alice, file-editor\n";
    std::fs::write(&policy_path, initial_csv).unwrap();

    let provider = Casbin::new(Options {
        model_path: Some(missing_model_path),
        model_text: Some(RBAC_MODEL.to_owned()),
        policy_path: Some(policy_path.clone()),
    })
    .await
    .unwrap();
    assert!(
        provider
            .can("alice", "edit", "doc-1", Context::default())
            .await
            .unwrap()
    );
    provider.assign("bob", "file-editor", None).await.unwrap();
    assert!(
        provider
            .can("bob", "edit", "doc-1", Context::default())
            .await
            .unwrap()
    );
    // File on disk must remain untouched because auto_save is disabled.
    assert_eq!(std::fs::read_to_string(&policy_path).unwrap(), initial_csv);

    // 2. model_path alone loads model from disk when model_text is None.
    let model_path = dir.path().join("rbac.conf");
    std::fs::write(&model_path, RBAC_MODEL).unwrap();
    let from_file = Casbin::new(Options {
        model_path: Some(model_path),
        model_text: None,
        policy_path: Some(policy_path.clone()),
    })
    .await
    .unwrap();
    assert!(
        from_file
            .can("alice", "edit", "doc-1", Context::default())
            .await
            .unwrap()
    );
    assert!(
        !from_file
            .can("bob", "edit", "doc-1", Context::default())
            .await
            .unwrap()
    );

    // 3. Empty ABAC conditions map is accepted, context parameter on can() is ignored cleanly,
    //    external-role add_permission falls back to Casbin policies, and unknown delete/remove are no-ops.
    let role = from_file
        .create_role(CreateRole {
            name: "reader".into(),
            description: None,
            permissions: vec![Permission {
                id: String::new(),
                action: "read".into(),
                resource: "docs".into(),
                conditions: Some(Map::new()),
            }],
        })
        .await
        .unwrap();
    assert!(role.permissions[0].id.starts_with("perm-"));
    from_file.assign("carol", "reader", None).await.unwrap();
    let mut ctx = Map::new();
    ctx.insert("orgId".into(), json!("org-1"));
    assert!(
        from_file
            .can(
                "carol",
                "read",
                "docs",
                Context {
                    scope: None,
                    attributes: Some(&ctx),
                },
            )
            .await
            .unwrap()
    );

    from_file
        .add_permission(
            "external-role",
            Permission {
                id: "ext-1".into(),
                action: "list".into(),
                resource: "items".into(),
                conditions: None,
            },
        )
        .await
        .unwrap();
    let ext_perms = from_file.get_permissions("external-role").await.unwrap();
    assert_eq!(ext_perms.len(), 1);
    assert_eq!(ext_perms[0].id, "policy-0");
    assert_eq!(ext_perms[0].action, "list");
    assert_eq!(ext_perms[0].resource, "items");

    // Non-existent role/permission deletes are safe no-ops.
    from_file.delete_role("nonexistent-role-id").await.unwrap();
    from_file
        .remove_permission("unknown-role", "p1")
        .await
        .unwrap();
    from_file
        .remove_permission("reader", "unknown-perm-id")
        .await
        .unwrap();

    // 4. Custom adapter wiring via Casbin::with_adapter.
    struct SeededAdapter(MemoryAdapter);
    #[async_trait::async_trait]
    impl Adapter for SeededAdapter {
        async fn load_policy(&mut self, m: &mut dyn Model) -> casbin::Result<()> {
            m.add_policy(
                "p",
                "p",
                vec!["seeded".into(), "publish".into(), "articles".into()],
            );
            m.add_policy("g", "g", vec!["dana".into(), "seeded".into()]);
            Ok(())
        }
        async fn load_filtered_policy<'a>(
            &mut self,
            m: &mut dyn Model,
            f: Filter<'a>,
        ) -> casbin::Result<()> {
            self.0.load_filtered_policy(m, f).await
        }
        async fn save_policy(&mut self, m: &mut dyn Model) -> casbin::Result<()> {
            self.0.save_policy(m).await
        }
        async fn clear_policy(&mut self) -> casbin::Result<()> {
            self.0.clear_policy().await
        }
        fn is_filtered(&self) -> bool {
            self.0.is_filtered()
        }
        async fn add_policy(
            &mut self,
            sec: &str,
            ptype: &str,
            rule: Vec<String>,
        ) -> casbin::Result<bool> {
            self.0.add_policy(sec, ptype, rule).await
        }
        async fn add_policies(
            &mut self,
            sec: &str,
            ptype: &str,
            rules: Vec<Vec<String>>,
        ) -> casbin::Result<bool> {
            self.0.add_policies(sec, ptype, rules).await
        }
        async fn remove_policy(
            &mut self,
            sec: &str,
            ptype: &str,
            rule: Vec<String>,
        ) -> casbin::Result<bool> {
            self.0.remove_policy(sec, ptype, rule).await
        }
        async fn remove_policies(
            &mut self,
            sec: &str,
            ptype: &str,
            rules: Vec<Vec<String>>,
        ) -> casbin::Result<bool> {
            self.0.remove_policies(sec, ptype, rules).await
        }
        async fn remove_filtered_policy(
            &mut self,
            sec: &str,
            ptype: &str,
            field_index: usize,
            field_values: Vec<String>,
        ) -> casbin::Result<bool> {
            self.0
                .remove_filtered_policy(sec, ptype, field_index, field_values)
                .await
        }
    }

    let adapted = Casbin::with_adapter(Options::default(), SeededAdapter(MemoryAdapter::default()))
        .await
        .unwrap();
    assert!(
        adapted
            .can("dana", "publish", "articles", Context::default())
            .await
            .unwrap()
    );
    assert_eq!(adapted.get_roles("dana").await.unwrap()[0].name, "seeded");
}
