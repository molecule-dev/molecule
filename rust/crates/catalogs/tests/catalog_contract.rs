use std::collections::BTreeSet;

use molecule_api_catalogs::{ai_models, email_defaults, locale_catalog, locale_packages};

#[test]
fn every_locale_package_exposes_its_synced_dictionaries() {
    assert!(locale_packages().len() > 0);
    for package in locale_packages() {
        let catalog = locale_catalog(package).unwrap();
        assert!(catalog.contains_key("en"));
        let exports = catalog
            .values()
            .map(|locale| &locale.export)
            .collect::<BTreeSet<_>>();
        assert_eq!(catalog.len(), exports.len());
        assert!(catalog.values().all(|locale| !locale.messages.is_empty()));
    }
    assert!(locale_catalog("@molecule/api-locales-unused").is_none());
}

#[test]
fn bundles_upstream_model_definitions_and_email_keys() {
    let ai_models = ai_models();
    assert!(!ai_models.is_empty());
    assert!(ai_models.iter().all(|model| model.is_object()));
    let email = email_defaults();
    assert!(!email.keys.is_empty());
    assert!(
        email
            .keys
            .values()
            .all(|key| email.templates[key]["key"] == *key)
    );
}
