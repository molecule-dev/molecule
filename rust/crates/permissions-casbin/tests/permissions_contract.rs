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
