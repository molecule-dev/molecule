# Go API parity

Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard and `go/parity.json`. CI runs the same command with `--check`.

<!-- prettier-ignore -->
| API package group | Total | Verified | Partial | Unported |
| --- | ---: | ---: | ---: | ---: |
| ai | 7 | 0 | 0 | 7 |
| bonds | 271 | 0 | 43 | 228 |
| ci | 1 | 0 | 0 | 1 |
| core | 101 | 0 | 20 | 81 |
| infrastructure | 4 | 0 | 2 | 2 |
| locales | 37 | 37 | 0 | 0 |
| middleware | 7 | 0 | 5 | 2 |
| resources | 51 | 0 | 6 | 45 |
| staging | 1 | 0 | 0 | 1 |
| testing | 2 | 0 | 0 | 2 |
| utilities | 34 | 0 | 6 | 28 |
| **All packages** | 516 | 37 | 82 | 397 |

Evidence modes count packages and may overlap.

<!-- prettier-ignore -->
| Verification mode | Packages with evidence |
| --- | ---: |
| client-e2e | 7 |
| contract | 85 |
| local-live | 31 |
| stub-server | 24 |
| vendor-live | 17 |

Every row in [the inventory](parity.json) comes from an API package in the root npm workspaces. Packages start as unported. Add implementation files, named test cases and verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use partial for a subset of a public contract and verified for its complete contract.
