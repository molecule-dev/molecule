# @molecule/api-deploy-rollout-fly

## 2.0.3

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 2.0.2

### Patch Changes

- A Machine listing whose image is missing its registry or repository now reads as unreadable instead of as a second build.

## 2.0.0

### Major Changes

- 0bc0b7c: Return per-Machine `machineVersions` instead of a shared `version` from `assertHomogeneousFlyMachines`, allowing rolling deployments to bind patches to each Machine's own instance.

## 1.1.0

### Minor Changes

- 770b742: Fly Machines provider for rolling deploys: in-place restarts with a restore path, grow-then-shrink clones, and the homogeneous Machine-list refusal.
