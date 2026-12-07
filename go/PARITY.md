# Go API parity

Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard and `go/parity.json`. CI runs the same command with `--check`.

<!-- prettier-ignore -->
| API package group | Total | Verified | Partial | Unported |
| --- | ---: | ---: | ---: | ---: |
| ai | 7 | 0 | 0 | 7 |
| bonds | 271 | 0 | 96 | 175 |
| ci | 1 | 0 | 0 | 1 |
| core | 101 | 1 | 43 | 57 |
| infrastructure | 4 | 0 | 3 | 1 |
| locales | 37 | 37 | 0 | 0 |
| middleware | 7 | 0 | 6 | 1 |
| resources | 51 | 0 | 30 | 21 |
| staging | 1 | 0 | 0 | 1 |
| testing | 2 | 0 | 0 | 2 |
| utilities | 34 | 0 | 10 | 24 |
| **All packages** | 516 | 38 | 188 | 290 |

Evidence modes count packages and may overlap.

<!-- prettier-ignore -->
| Verification mode | Packages with evidence |
| --- | ---: |
| browser-e2e | 0 |
| client-e2e | 9 |
| contract | 149 |
| local-live | 77 |
| stub-server | 73 |
| vendor-live | 42 |

Every row in [the inventory](parity.json) comes from an API package in the root npm workspaces. Packages start as unported. Add implementation files, named test cases and verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use partial for a subset of a public contract and verified for its complete contract.
