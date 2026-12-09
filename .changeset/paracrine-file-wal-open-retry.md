---
'@molecule/api-paracrine-file': patch
---

Retry transient SQLite lock-upgrade conflicts during initial WAL mode activation so concurrent processes can open a fresh store cleanly.
