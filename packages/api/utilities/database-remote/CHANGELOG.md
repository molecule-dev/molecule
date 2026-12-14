# @molecule/api-database-remote

## 1.1.1

### Patch Changes

- Updated dependencies
  - @molecule/api-uptime@1.1.1

## 1.1.0

### Minor Changes

- A registered database reaches public addresses only. A server URL is read as a server address and nothing else: it must start with its engine's own scheme, the host is judged, the driver dials the checked address, and any other setting in the URL is refused, so a person who registers a database cannot make this process reach your network or read files on this machine. A URL that names several servers is refused. A SQLite file is opened only inside a directory named in `sqliteRoots`. To reach databases inside your own network, pass `allowPrivateNetworks: true` to `connectRemote`.

## 1.0.7

### Patch Changes

- Checks lazy database driver loading against the installed driver declarations.

## 1.0.6

### Patch Changes

- The examples read the database password from the environment instead of writing it into the URL.

## 1.0.5

### Patch Changes

- Peer dependency ranges now include the versions these packages are tested with (vue-router 5, better-sqlite3 13).

## 1.0.4

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.
