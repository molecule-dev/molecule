# Go API parity

Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard and `go/parity.json`. CI runs the same command with `--check`.

<!-- prettier-ignore -->
| API package group | Total | Verified | Partial | Unported |
| --- | ---: | ---: | ---: | ---: |
| ai | 7 | 0 | 5 | 2 |
| bonds | 271 | 1 | 129 | 141 |
| ci | 1 | 0 | 0 | 1 |
| core | 101 | 6 | 50 | 45 |
| infrastructure | 4 | 0 | 3 | 1 |
| locales | 37 | 37 | 0 | 0 |
| middleware | 7 | 0 | 7 | 0 |
| resources | 51 | 0 | 35 | 16 |
| staging | 1 | 0 | 0 | 1 |
| testing | 2 | 0 | 0 | 2 |
| utilities | 34 | 0 | 14 | 20 |
| **All packages** | 516 | 44 | 243 | 229 |

Evidence modes count packages and may overlap.

<!-- prettier-ignore -->
| Verification mode | Packages with evidence |
| --- | ---: |
| browser-e2e | 5 |
| client-e2e | 12 |
| contract | 182 |
| local-live | 91 |
| stub-server | 106 |
| vendor-live | 73 |

Every row in [the inventory](parity.json) comes from an API package in the root npm workspaces. Packages start as unported. Add implementation files, named test cases and verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use partial for a subset of a public contract and verified for its complete contract.
