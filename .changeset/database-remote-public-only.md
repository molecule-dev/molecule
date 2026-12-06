---
'@molecule/api-database-remote': minor
---

A registered database reaches public addresses only. A server URL is read as a server address and nothing else: it must start with its engine's own scheme, the host is judged, the driver dials the checked address, and any other setting in the URL is refused, so a person who registers a database cannot make this process reach your network or read files on this machine. A URL that names several servers is refused. A SQLite file is opened only inside a directory named in `sqliteRoots`. To reach databases inside your own network, pass `allowPrivateNetworks: true` to `connectRemote`.
