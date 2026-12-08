# Go API parity

Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard and `go/parity.json`. CI runs the same command with `--check`.

<!-- prettier-ignore -->
| API package group | Total | Verified | Partial | Unported |
| --- | ---: | ---: | ---: | ---: |
| ai | 7 | 0 | 7 | 0 |
| bonds | 277 | 55 | 222 | 0 |
| ci | 1 | 0 | 1 | 0 |
| core | 101 | 86 | 15 | 0 |
| infrastructure | 6 | 1 | 5 | 0 |
| locales | 37 | 37 | 0 | 0 |
| middleware | 7 | 7 | 0 | 0 |
| resources | 51 | 11 | 40 | 0 |
| staging | 1 | 0 | 1 | 0 |
| testing | 2 | 0 | 2 | 0 |
| utilities | 34 | 10 | 24 | 0 |
| **All packages** | 524 | 207 | 317 | 0 |

Evidence modes count packages and may overlap.

<!-- prettier-ignore -->
| Verification mode | Packages with evidence |
| --- | ---: |
| browser-e2e | 5 |
| client-e2e | 29 |
| contract | 351 |
| local-live | 183 |
| stub-server | 193 |
| vendor-live | 103 |

Every row in [the inventory](parity.json) comes from an API package in the root npm workspaces. Packages start as unported. Add implementation files, named test cases and verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use partial for a subset of a public contract and verified for its complete contract.
