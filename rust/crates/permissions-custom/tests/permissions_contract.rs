use std::{path::Path, process::Command, sync::Arc};

use molecule_api::{
    bond::Registry,
    permissions::{Context, CreateRole, PERMISSIONS, Permission, PermissionsProvider},
};
use molecule_api_permissions_custom::CustomPermissions;
use serde_json::{Value, json};

#[tokio::test]
async fn scoped_role_lifecycle_enforces_wildcards_and_attribute_conditions() {
    let registry = Registry::default();
    assert!(registry.get(PERMISSIONS).is_none());
    registry.bond(PERMISSIONS, Arc::new(CustomPermissions::default()));
    let provider = registry.require(PERMISSIONS).unwrap();
    let role = provider
        .create_role(CreateRole {
            name: "rust-editor".to_owned(),
            description: Some("Owned fixtures".to_owned()),
            permissions: vec![Permission {
                action: "read".to_owned(),
                resource: "*".to_owned(),
                conditions: json!({"level":2,"approved":true}).as_object().cloned(),
                ..Permission::default()
            }],
        })
        .await
        .unwrap();
    assert_eq!(role.id, "role-1");
    assert!(role.permissions[0].id.starts_with("perm-"));
    provider
        .assign("rust-person", "rust-editor", Some("rust-org"))
        .await
        .unwrap();
    provider
        .assign("rust-person", "rust-editor", Some("rust-org"))
        .await
        .unwrap();
    provider
        .assign("rust-person", "rust-absent", None)
        .await
        .unwrap();
    let roles = provider.get_roles("rust-person").await.unwrap();
    assert_eq!(roles.len(), 2);
    assert_eq!(roles[0].scope.as_deref(), Some("rust-org"));
    assert_eq!(roles[1].id, "rust-absent");
    assert!(roles[1].permissions.is_empty());
    let attrs = json!({"level":2.0,"approved":true});
    let correct = Context {
        scope: Some("rust-org"),
        attributes: attrs.as_object(),
    };
    let wrong = Context {
        scope: Some("rust-other-org"),
        attributes: attrs.as_object(),
    };
    assert!(
        provider
            .can("rust-person", "read", "rust-project", correct)
            .await
            .unwrap()
    );
    assert!(
        !provider
            .can("rust-person", "read", "rust-project", wrong)
            .await
            .unwrap()
    );
    assert!(
        !provider
            .can("rust-person", "read", "rust-project", Context::default())
            .await
            .unwrap()
    );
    let bad_value = json!({"level":"2","approved":true});
    assert!(
        !provider
            .can(
                "rust-person",
                "read",
                "rust-project",
                Context {
                    attributes: bad_value.as_object(),
                    ..correct
                }
            )
            .await
            .unwrap()
    );
    assert!(
        !provider
            .can("rust-another-person", "read", "rust-project", correct)
            .await
            .unwrap()
    );
    let write = Permission {
        id: "rust-write".to_owned(),
        action: "write".to_owned(),
        resource: "rust-project".to_owned(),
        conditions: None,
    };
    provider
        .add_permission("rust-editor", write.clone())
        .await
        .unwrap();
    assert_eq!(
        provider
            .get_permissions("rust-editor")
            .await
            .unwrap()
            .last(),
        Some(&write)
    );
    assert!(
        provider
            .can("rust-person", "write", "rust-project", correct)
            .await
            .unwrap()
    );
    provider
        .remove_permission("rust-editor", &write.id)
        .await
        .unwrap();
    assert!(
        !provider
            .can("rust-person", "write", "rust-project", correct)
            .await
            .unwrap()
    );
    provider
        .revoke("rust-person", "rust-editor", Some("rust-other-org"))
        .await
        .unwrap();
    assert!(
        provider
            .can("rust-person", "read", "rust-project", correct)
            .await
            .unwrap()
    );
    provider
        .revoke("rust-person", "rust-editor", Some("rust-org"))
        .await
        .unwrap();
    assert!(
        !provider
            .can("rust-person", "read", "rust-project", correct)
            .await
            .unwrap()
    );
    provider
        .assign("rust-person", "rust-editor", None)
        .await
        .unwrap();
    provider
        .assign("rust-second-person", "rust-editor", None)
        .await
        .unwrap();
    provider.delete_role(&role.id).await.unwrap();
    assert!(
        provider
            .get_roles("rust-second-person")
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        provider
            .get_permissions("rust-editor")
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(provider.get_roles("rust-person").await.unwrap().len(), 1);
}

#[tokio::test]
async fn disabled_wildcards_and_structured_attributes_never_broaden_access() {
    let provider = CustomPermissions::new(false);
    provider
        .create_role(CreateRole {
            name: "rust-copy".to_owned(),
            description: None,
            permissions: vec![
                Permission {
                    action: "*".to_owned(),
                    resource: "*".to_owned(),
                    ..Permission::default()
                },
                Permission {
                    action: "open".to_owned(),
                    resource: "rust-lockbox".to_owned(),
                    conditions: json!({"owner":{"id":"rust-fixture"}}).as_object().cloned(),
                    ..Permission::default()
                },
                Permission {
                    action: "inspect".to_owned(),
                    resource: "rust-lockbox".to_owned(),
                    conditions: json!({"tag":null}).as_object().cloned(),
                    ..Permission::default()
                },
            ],
        })
        .await
        .unwrap();
    provider
        .assign("rust-person", "rust-copy", None)
        .await
        .unwrap();
    let attributes = json!({"owner":{"id":"rust-fixture"}, "tag":null});
    let context = Context {
        attributes: attributes.as_object(),
        ..Context::default()
    };
    assert!(
        !provider
            .can("rust-person", "read", "rust-lockbox", context)
            .await
            .unwrap()
    );
    assert!(
        !provider
            .can("rust-person", "open", "rust-lockbox", context)
            .await
            .unwrap()
    );
    assert!(
        provider
            .can("rust-person", "inspect", "rust-lockbox", context)
            .await
            .unwrap()
    );
    assert!(
        !provider
            .can("rust-person", "inspect", "rust-lockbox", Context::default())
            .await
            .unwrap()
    );
    assert!(
        provider
            .can("rust-person", "*", "*", Context::default())
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn scope_conditions_use_the_trusted_scope_instead_of_extra_attributes() {
    let provider = CustomPermissions::default();
    install_scope_role(&provider).await;
    for (trusted_scope, attribute_scope, allowed) in [
        (Some("rust-org"), "rust-unrelated", true),
        (Some("rust-unrelated"), "rust-org", false),
        (None, "rust-org", false),
    ] {
        let attributes = json!({"level": 2, "scope": attribute_scope});
        let context = Context {
            scope: trusted_scope,
            attributes: attributes.as_object(),
        };
        assert_eq!(
            provider
                .can("rust-person", "read", "rust-document", context)
                .await
                .unwrap(),
            allowed
        );
    }
}

#[tokio::test]
#[ignore = "requires installing the exact published custom permissions bond"]
async fn scoped_permissions_match_the_published_role_and_condition_contract() {
    let module = std::env::var_os("MOLECULE_TEST_PERMISSIONS_JS_MODULE")
        .expect("set MOLECULE_TEST_PERMISSIONS_JS_MODULE to the published entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/permissions-reference.mjs");
    let output = Command::new("node")
        .arg(fixture)
        .arg(module)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published permissions fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let provider = CustomPermissions::default();
    install_scope_role(&provider).await;
    provider
        .assign("rust-person", "rust-editor", Some("rust-other-org"))
        .await
        .unwrap();
    provider
        .assign("rust-person", "rust-editor", Some("rust-other-org"))
        .await
        .unwrap();
    let mut decisions = Vec::new();
    for (scope, level) in [
        (Some("rust-org"), json!(2.0)),
        (Some("rust-other-org"), json!(2)),
        (None, json!(2)),
        (Some("rust-org"), json!("2")),
        (Some("rust-org"), Value::Null),
    ] {
        let attrs = json!({"level": level});
        decisions.push(
            provider
                .can(
                    "rust-person",
                    "read",
                    "rust-document",
                    Context {
                        scope,
                        attributes: attrs.as_object(),
                    },
                )
                .await
                .unwrap(),
        );
    }
    let roles = provider.get_roles("rust-person").await.unwrap();
    provider.delete_role("role-1").await.unwrap();
    let removed = provider.get_roles("rust-person").await.unwrap();
    assert_eq!(
        json!({"decisions": decisions, "roles": roles, "afterDelete": removed}),
        reference
    );
}

async fn install_scope_role(provider: &CustomPermissions) {
    provider
        .create_role(CreateRole {
            name: "rust-editor".into(),
            description: None,
            permissions: vec![Permission {
                id: "rust-scope-read".into(),
                action: "read".into(),
                resource: "*".into(),
                conditions: json!({"scope": "rust-org", "level": 2})
                    .as_object()
                    .cloned(),
            }],
        })
        .await
        .unwrap();
    provider
        .assign("rust-person", "rust-editor", None)
        .await
        .unwrap();
}
