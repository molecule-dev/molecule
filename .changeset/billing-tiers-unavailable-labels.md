---
'@molecule/api-billing-routes': minor
'@molecule/app-billing-react': minor
'@molecule/app-billing-vue': minor
'@molecule/app-billing-svelte': minor
'@molecule/app-billing-solid': minor
'@molecule/app-billing-angular': minor
'@molecule/app-settings-panel-react': minor
'@molecule/app-settings-panel-vue': minor
'@molecule/app-settings-panel-svelte': minor
'@molecule/app-settings-panel-solid': minor
'@molecule/app-settings-panel-angular': minor
---

Forward optional tier `description` and `features` through `GET /api/billing/tiers` and `PricingTierEntry`, automatically treat paid tiers missing `stripePriceId` as unavailable unless opted in with `unavailable: false`, and add per-state `Tier.actionLabels` without letting generic `actionLabel` replace the disabled Unavailable state.
