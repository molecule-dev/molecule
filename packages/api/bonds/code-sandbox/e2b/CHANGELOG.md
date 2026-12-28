# @molecule/api-code-sandbox-e2b

## 1.5.1

### Patch Changes

- Use setProvider from @molecule/api-code-sandbox in Quick Start examples so sandbox providers register under the code-sandbox bond category.

## 1.5.0

### Minor Changes

- Add passive `countActive()` capability to `SandboxProvider` and implement it in the E2B bond.

## 1.4.6

### Patch Changes

- Types sandbox, snapshot and volume operations against the E2B SDK.

## 1.4.5

### Patch Changes

- Updates the e2b SDK to 2.64.0.

## 1.4.4

### Patch Changes

- Raise the `@molecule/*` peer dependency floor to the first version that exports everything this package imports.

## 1.4.3

### Patch Changes

- Removes a no-op rejection handler from the sandbox listing.

## 1.4.2

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.4.1

### Patch Changes

- Allow a separate bounded archive size limit while preserving the extracted file-content limit.

## 1.4.0

### Minor Changes

- Transfer bounded deploy archives directly from the build sandbox to the destination through expiring source reads, with relay fallback and combined import finalization.

### Patch Changes

- Transfer archives through expiring source reads without exposing storage write credentials, and enforce archive size bounds at the receiver.

## 1.3.3

### Patch Changes

- Normalize missing passive sandbox files across E2B SDK error subclasses.

## 1.3.2

### Patch Changes

- Calls on a sandbox now wait for a snapshot of it in progress instead of failing as "sandbox not found".
- Coordinate all sandbox SDK requests with snapshots and bound snapshot waits without replaying commands.

## 1.3.1

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.3.0

### Minor Changes

- Add passive sandbox file access that preserves running state and existing lifecycle deadlines.

### Patch Changes

- Execute the requested command on native terminals and clean up failed terminal startup.

## 1.2.17

### Patch Changes

- Keep output a command prints before its handle is returned, and report a command as finished only when the sandbox says it exited.

## 1.2.16

### Patch Changes

- Declare `hostingCapabilities` as unfit for long-lived public hosting (sandboxes have bounded lifetimes and no routable address) so capability-gated wiring refuses the role by default.

## 1.2.14

### Patch Changes

- 157776f: `exportFiles` reads a large archive back with a five-minute request budget instead of the SDK's 60-second default.

## 1.2.13

### Patch Changes

- 43c753c: The open network policy no longer lists `0.0.0.0/8`, which E2B refuses as a denied CIDR.

## 1.2.12

### Patch Changes

- 0546142: `applyNetwork(allowOut, { open: true })` allows every public host while denying all private, loopback, link-local and other non-public IPv4 ranges.

## 1.2.11

### Patch Changes

- fa529a6: Applying a non-empty egress allow-list to a sandbox that cannot enforce one now fails with an error instead of silently leaving the sandbox with unrestricted outbound traffic.
- 4c23657: An archive import spools the bytes each chunk carried when it was yielded, so a producer that reuses one buffer no longer corrupts the imported tree.
- 2553431: `list()` no longer resets the deadline of the sandboxes it enumerates: polling an account used to rewrite every running sandbox's timeout to the provider default, which paused sandboxes that had been kept alive and kept idle ones billing.
- 0e7fbc2: Retry loading the E2B SDK client after a failed load instead of caching the failure for the life of the process.
- 4e937e8: Creating a named volume is idempotent across concurrent boots: a create that loses the race to another boot now reports success once the volume exists, instead of failing the boot.

## 1.2.10

### Patch Changes

- 800dd64: `list()` stops starting new sandbox connects once one has failed, instead of connecting to every remaining sandbox on behalf of a call that already failed.

## 1.2.9

### Patch Changes

- a4e488d: A failed `importFiles` spool/extract or `exportFiles` archive create now fails with the failing stage's name and the command's stderr instead of the SDK's bare "exit status N" error.
- 9b6c584: exec() clears the timers its wait race armed, so a command that finished no longer holds the process's event loop open for the grace window.
- d0ed83f: `list()` keeps at most 16 sandbox connects in flight instead of one per running sandbox at once — a fleet sweep stays concurrent without spending a socket and file descriptor per sandbox on every poll.
- d5760f6: `list()` connects to all running sandboxes concurrently instead of one round trip at a time, so enumerating a fleet costs one connect latency rather than one per sandbox.
- 5c16ad4: A sandbox listing the adapter cannot read (an SDK shape change — a new envelope or a null) is now a thrown error instead of an empty array, so no caller mistakes an unreadable listing for "no sandboxes exist", and volume/snapshot usage checks never act on that answer.

## 1.2.8

### Patch Changes

- 5091a16: A command whose process is gone while its output stream is still held now reports exit code 137 instead of a fabricated 0, so a killed build fails instead of shipping partial output.

## 1.2.7

### Patch Changes

- 6e0d476: The README describes the import transfer as it works (spooled into the sandbox in pieces) and the AES and encrypted-uploads bonds declare the encryption core version they import from.
- 40fb13e: `importFiles` spools in bounded pieces whatever the chunk size it is given; `exportFiles` removes its temporary archive on failure too and names it uniquely.

## 1.2.6

### Patch Changes

- 9b635de: `importFiles` spools the archive into the sandbox in 8 MB pieces instead of holding the whole archive in memory.

## 1.2.5

### Patch Changes

- 3e5f830: The `verifyEgress()` probe sandbox is now created to be killed at its deadline instead of paused, so a leaked probe never leaves a snapshot on the host.
- e273dde: Optional `readFileBytes` / `writeFileBytes` on the sandbox handle for exact binary file I/O; the E2B bond implements them through the envd file API.

## 1.2.4

### Patch Changes

- 7c23e98: A probe sandbox with no network is reported as inconclusive, not as open egress.

## 1.2.3

### Patch Changes

- Security dependency bumps for the audit gate: e2b 2.38.3 → 2.51.0, nodemailer 9.1.1 → 10.0.12 (a process-global DNS cache could reuse a TLS `servername` across transports), undici 7.29.0 → 7.30.0 (DoS via an unhandled WebSocket-permessage error). No API changes — the same `createTransport`/`sendMail` calls, the same webhook delivery and preview-fetch code, the same E2B `Sandbox` methods.

## 1.2.2

### Patch Changes

- d230e8c: `create()` destroys the sandbox when its egress policy fails to apply, and `verifyEgress()` retries destroying its probe sandbox and reports one it could not remove.

## 1.2.0

### Minor Changes

- 95b459b: Persist a project's files beyond its sandbox: `create()` mounts a named volume at a caller-chosen path, `createVolume`/`removeVolume`/`volumeExists`/`listVolumes` manage volumes, and `commitTemplate`/`getTemplate`/`listTemplates`/`removeTemplate` capture and restore sandboxes as E2B snapshots.
- e935836: Adds `spawn()` — a long-running process with streaming stdout/stderr, writable stdin and `kill()`, plus `pty: { cols, rows }` for a real terminal where Ctrl-C interrupts the foreground job and `resize()` renegotiates the width. `exec()` now starts every command in the background and waits on its handle, so a launch that leaves a detached child behind returns its real exit code immediately instead of blocking until the deadline, and a command ending in `&` reports its actual output and exit code instead of a fabricated success.

### Patch Changes

- 0d4a6b7: `exec()` no longer blocks for its whole timeout when a command leaves something behind holding its output stream — a detached supervisor, a daemon that keeps its descriptors. It now checks whether the started process is still running and returns as soon as the command itself is over.
- e034e49: `hibernate()`, `stop()` and `sleep()` now pause the sandbox or throw — an SDK build with no pause method used to resolve a success-shaped `noop` outcome while the sandbox kept running. They prefer the supported `pause()` over the deprecated `betaPause()`, and treat an already-paused sandbox as success.
- 8adb020: Correct the docs: `verifyEgress` is implemented and observes egress from inside a throwaway sandbox, rather than being unimplemented.

## 1.1.0

### Minor Changes

- b87a556: `get()` now returns `null` only for a sandbox that does not exist and throws on any other failure, a new `describe(id)` reads a sandbox's record without connecting (so a status check never resumes a paused sandbox, and a paused one reports `sleeping`), and sandboxes are created with `onTimeout: pause` instead of E2B's default `kill`. `list()` skips paused sandboxes rather than waking them.

### Patch Changes

- d1101ec: `exportFiles(path)` now roots the archive at the last segment of `path` (`my-app/…`), matching the core contract and the Docker bond, and shell-quotes paths in `exportFiles`/`importFiles`.

## 1.0.4

### Patch Changes

- Declare `@bufbuild/protobuf` (the major the E2B SDK's Connect RPC chain requires) so installs that skip automatic peer resolution — e.g. `legacy-peer-deps` — still place a compatible copy on the resolution path.
