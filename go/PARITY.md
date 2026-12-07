# Go API parity

Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard and `go/parity.json`. CI runs the same command with `--check`.

<!-- prettier-ignore -->
| API package group | Total | Verified | Partial | Unported |
| --- | ---: | ---: | ---: | ---: |
| ai | 7 | 0 | 5 | 2 |
| bonds | 271 | 17 | 152 | 102 |
| ci | 1 | 0 | 1 | 0 |
| core | 101 | 16 | 56 | 29 |
| infrastructure | 4 | 0 | 3 | 1 |
| locales | 37 | 37 | 0 | 0 |
| middleware | 7 | 4 | 3 | 0 |
| resources | 51 | 0 | 51 | 0 |
| staging | 1 | 0 | 1 | 0 |
| testing | 2 | 0 | 2 | 0 |
| utilities | 34 | 1 | 16 | 17 |
| **All packages** | 516 | 75 | 290 | 151 |

Evidence modes count packages and may overlap.

<!-- prettier-ignore -->
| Verification mode | Packages with evidence |
| --- | ---: |
| browser-e2e | 5 |
| client-e2e | 28 |
| contract | 228 |
| local-live | 112 |
| stub-server | 129 |
| vendor-live | 86 |

Every row in [the inventory](parity.json) comes from an API package in the root npm workspaces. Packages start as unported. Add implementation files, named test cases and verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use partial for a subset of a public contract and verified for its complete contract.
