# Go API parity

Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard and `go/parity.json`. CI runs the same command with `--check`.

<!-- prettier-ignore -->
| API package group | Total | Verified | Partial | Unported |
| --- | ---: | ---: | ---: | ---: |
| ai | 7 | 5 | 2 | 0 |
| bonds | 277 | 117 | 160 | 0 |
| ci | 1 | 1 | 0 | 0 |
| core | 101 | 99 | 2 | 0 |
| infrastructure | 6 | 2 | 4 | 0 |
| locales | 37 | 37 | 0 | 0 |
| middleware | 7 | 7 | 0 | 0 |
| resources | 51 | 22 | 29 | 0 |
| staging | 1 | 0 | 1 | 0 |
| testing | 2 | 1 | 1 | 0 |
| utilities | 34 | 26 | 8 | 0 |
| **All packages** | 524 | 317 | 207 | 0 |

Evidence modes count packages and may overlap.

<!-- prettier-ignore -->
| Verification mode | Packages with evidence |
| --- | ---: |
| browser-e2e | 5 |
| client-e2e | 29 |
| contract | 397 |
| local-live | 200 |
| stub-server | 196 |
| vendor-live | 108 |

Every row in [the inventory](parity.json) comes from an API package in the root npm workspaces. Packages start as unported. Add implementation files, named test cases and verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use partial for a subset of a public contract and verified for its complete contract.
