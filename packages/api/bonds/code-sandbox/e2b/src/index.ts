/**
 * E2B (e2b.dev) code sandbox provider.
 *
 * E2B runs isolated Firecracker microVMs purpose-built for agent/dev workloads:
 * a sandbox spawns from a golden **template** (a Dockerfile-built image with the
 * whole dependency set baked in) in ~1s, exposes every internal port at
 * `https://<port>-<id>.e2b.app`, pauses/resumes with filesystem + memory state
 * preserved in ~1s, and governs outbound traffic by a DNS network policy. This
 * bond maps that platform onto the `@molecule/api-code-sandbox` contract through
 * the official `e2b` SDK.
 *
 * The design that makes it fast: a single golden SUPERSET template carries the
 * entire `@molecule` fleet node_modules + postgres + warmed Vite deps, so a boot
 * only copies the ONE selected app's source in and starts the dev servers — no
 * per-boot `npm install`. The app template sources are not baked into the
 * image; they are copied in at boot.
 *
 * Archive exports enforce `maxBytes` on the source tree. `maxArchiveBytes`
 * optionally provides a separate gzip archive ceiling for tar metadata and
 * padding; without it the archive also uses `maxBytes`. The destination still
 * enforces both its archive and extracted file-content limits.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-code-sandbox'
 * import { provider } from '@molecule/api-code-sandbox-e2b'
 *
 * setProvider(provider)
 * // Requires E2B_API_KEY (and E2B_TEMPLATE_ID for the golden superset template).
 * ```
 *
 * @example
 * ```typescript
 * import { createProvider } from '@molecule/api-code-sandbox-e2b'
 *
 * const provider = createProvider({
 *   templateId: 'molecule-superset',
 *   defaultPreviewPort: 5173,
 *   // Deny-by-default egress: everything not listed here is blocked, raw IPs
 *   // included. An empty/omitted list applies NO policy at all.
 *   defaultAllowOut: ['registry.npmjs.org', '*.npmjs.org', 'github.com'],
 * })
 * ```
 *
 * @remarks
 * - `exportArchive` prepares a rooted gzip tar and exposes one expiring READ
 *   through E2B's native `downloadUrl`. Signing stays in the control plane.
 *   It gives user code no storage write credential. Dispose the returned lease
 *   on every path. Receivers must enforce size bounds independently of the source.
 *   SDKs without signed expiring reads fall back to the caller's existing relay.
 * - `importFiles` spools an incoming archive into the sandbox in 8 MB pieces
 *   whatever the size of the chunks it is given; `exportFiles` reads the whole
 *   archive into memory once, so bound what you export.
 * - `importFiles` trusts the stream's length: an archive cut exactly between two
 *   tar members extracts cleanly (tar exits 0) and is reported complete. Give it
 *   a stream that errors on truncation (an authenticated encrypted stream does)
 *   or check a length or hash yourself.
 * **`verifyEgress` OBSERVES, it never attests.** It boots a throwaway sandbox,
 * applies `{ allowOut: [npm], denyOut: [ALL_TRAFFIC] }`, and curls an
 * allow-listed host, a non-allow-listed host AND a raw IP from inside it;
 * `filtered` requires the last two to be blocked while the first answers. Any
 * failure to run that probe is `inconclusive` — never `filtered`, because "I
 * could not look" must not reach a control plane as "I looked, and it is safe".
 *
 * **A probe that sees NO network is `inconclusive`, not `open`.** When the
 * allow-listed control host does not answer either, the probe sandbox itself has
 * no network and observed nothing about the policy. `open` requires a denied
 * probe to answer a real HTTP status. (A no-network probe once read as open and
 * kept a control plane from booting.)
 *
 * **E2B pauses, it does not stop.** `sleep()`/`stop()` both map to E2B pause
 * (FS + memory snapshot); `wake()`/`start()` reconnect by id. `hibernate()`/
 * `resume()` report `processesPreserved: true` because the memory snapshot
 * restores the process tree — unlike a Docker stop, a resumed E2B sandbox's
 * dev servers are still running.
 *
 * **`get()` RESUMES a paused sandbox — use `describe()` to look at one.**
 * Obtaining a handle is `POST /sandboxes/{id}/connect`, which resumes a paused
 * sandbox and extends its deadline. That is right for a caller about to USE the
 * sandbox and wrong for every status check: polling `get()` every few seconds
 * silently un-hibernates every sleeping project and bills for the compute while
 * the UI still says "asleep". `describe(id)` reads the record instead, reports
 * `sleeping` for a paused sandbox, and changes nothing.
 *
 * **`get()` returns `null` ONLY for a sandbox that does not exist.** Every other
 * failure throws. A control plane reads `null` as "gone", detaches the project
 * and rebuilds it from a template — and since an E2B microVM is the only copy of
 * a project's files, answering a transient 5xx with `null` destroys the user's
 * code. "I could not look" must never be delivered as "I looked, and it is not
 * there". The same rule governs `describe()`.
 *
 * **`hibernate()`/`stop()`/`sleep()` pause or THROW.** They never resolve a
 * success-shaped outcome for a sandbox that is still running: a caller's next act
 * is to record the sandbox as stopped, and a control plane that believes a running
 * sandbox is asleep bills for it and — with the kill timeout — watches it die at
 * its deadline instead of hibernating. Note the converse trap: a pause is undone by
 * the very next `get()`, since obtaining a handle connects. Anything that polls a
 * stopped sandbox (status, logs, files) must go through `describe()`.
 *
 * **`exec()` starts the command and waits on its HANDLE, never inline.** E2B's
 * inline `commands.run` waits for the whole process GROUP, so any command that
 * leaves a detached child behind — `nohup … >log 2>&1 &`, i.e. every dev-server
 * launch — blocks until the request deadline and then throws while the child is
 * running perfectly. Starting in the background and awaiting the handle returns
 * the STARTED process's real exit code in milliseconds, so a launcher learns
 * whether its command was accepted. Do not reintroduce the old shortcut of
 * sniffing the command string for a trailing `&`: it classified shell text
 * instead of observing the process, and got both halves wrong — a launch shaped
 * `… & fi` did not match and hung, while a user's `npm run build &` was answered
 * with a fabricated empty success.
 *
 * **`spawn()` is what an editor and a terminal need, and `exec()` cannot give.**
 * It returns a live process: streaming stdout/stderr, writable stdin, `kill()`.
 * Pass `pty: { cols, rows }` for a real controlling terminal — then Ctrl-C
 * (`0x03`) becomes SIGINT for the foreground job and `handle.resize({cols,rows})`
 * renegotiates the width. Omit it for a language server, whose framed JSON-RPC a
 * PTY would corrupt with echo and CR translation. A PTY request is REJECTED
 * rather than downgraded when the SDK build has no `pty` module, because a
 * terminal that silently got pipes is a terminal whose Ctrl-C does nothing.
 *
 * **Two ways to make a project outlive its sandbox, and they are not the same
 * strength.** A **volume** (`SandboxConfig.volumeName` + `volumeMountPath`) is
 * continuous: every write already lives outside the microVM, so losing the
 * sandbox loses nothing. A **snapshot** (`commitTemplate`, restored by
 * `create({ templateId })`) is point-in-time: a persistent image that survives
 * the sandbox, at the cost of everything written since the capture. Prefer the
 * volume; take snapshots when the account has no volumes, or as restore points
 * alongside one.
 *
 * **A volume needs a mount path, and `create()` refuses without one.** E2B
 * mounts shadow whatever the image had at that path, and this bond's superset
 * template keeps a multi-GB `/workspace/node_modules` there — so the obvious
 * default (the workspace root) is the one value that boots a project unable to
 * resolve a single import. Mount the app directory instead
 * (`/workspace/<appDir>`): the durable source lands on the volume and the
 * regenerable tooling stays on the faster image-backed rootfs.
 *
 * **A volume can only be attached when the sandbox is created.** There is no
 * attach-to-a-running-sandbox call, so a sandbox claimed from a pre-warmed pool
 * can never be given a project's volume afterwards — a project that needs one
 * must be booted fresh with it.
 *
 * **Volumes are a private beta on E2B.** An account without them answers
 * `403 use of volumes is not enabled`; ask E2B support to enable them. Every volume method throws in
 * that state rather than no-op-ing, because a control plane that believes it has
 * durable storage and does not is the failure this bond exists to prevent.
 *
 * **Snapshots ARE available and they do survive a kill** — verified live: a
 * sandbox was killed and a new one created from its snapshot came up with the
 * same files, in ~2.3 s. Capturing takes well under a second, leaves the sandbox
 * running, and re-using a name replaces that snapshot rather than adding one, so
 * a per-project restore point is a fixed-size resource. It BRIEFLY pauses the
 * sandbox and drops open connections (PTYs, command streams, websockets), so
 * capture when a project goes quiet — never underneath a live terminal.
 * New SDK requests wait for this process's snapshot of the same sandbox. Queue
 * waits and snapshot calls reject after one minute, while unfinished snapshots
 * keep the gate closed. Already-issued commands are never replayed. Separate
 * processes need a common request owner to coordinate their calls.
 * Snapshots include the whole filesystem and memory: `capturePaths` requires
 * paths to be present, it does not exclude other paths. Capture shared templates
 * only from clean, credential-free sources.
 *
 * **Sandboxes are created to PAUSE at their timeout, not to be killed.** E2B's
 * default is `onTimeout: 'kill'`, so a sandbox nothing touched for its lifetime
 * would be destroyed with its files. This bond creates every sandbox with
 * `lifecycle: { onTimeout: { action: 'pause', keepMemory: true } }`; the memory
 * snapshot is what lets `resume()` truthfully report `processesPreserved: true`.
 * The one exception is the throwaway `verifyEgress()` probe, created with
 * `lifecycle: { onTimeout: 'kill' }`: a pause writes a full snapshot to the
 * host's disk, and nobody resumes a probe. Every pause and every
 * `commitTemplate()` is a new snapshot build on a self-hosted box's disk, so
 * a pause-on-timeout sandbox you do not need back is disk you pay for — keep a
 * sandbox you intend to keep warm alive with `keepAlive(ms)`, and destroy one
 * you are done with rather than letting it time out.
 * Extending the deadline is `keepAlive(ms)` — call it from a real activity
 * signal (an open editor's heartbeat), never as a side effect of polling.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
