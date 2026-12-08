use molecule_api::permissions::{
    Context, CreateRole, Permission, PermissionError, PermissionsProvider,
};
use molecule_api_permissions_casbin::{Casbin, Options};
use serde_json::json;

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
