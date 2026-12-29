# @molecule/api-agent-runtime-pi

## 1.0.17

### Patch Changes

- Adds a Pi runtime model mapping for kimi-k3.2-flash.

## 1.0.16

### Patch Changes

- Adds a Pi runtime model mapping for claude-sonnet-5-6.
- Adds a Pi runtime model mapping for claude-opus-5-6.

## 1.0.15

### Patch Changes

- Adds a Pi runtime model mapping for gemini-helium.

## 1.0.14

### Patch Changes

- Adds Pi runtime model mappings for claude-fable-5-2 and gemini-4-carbon.

## 1.0.13

### Patch Changes

- Maps `gpt-6.3-astra-healthcare` to Pi's OpenAI provider.

## 1.0.12

### Patch Changes

- Maps `gpt-6.3-astra` to Pi's OpenAI provider.

## 1.0.11

### Patch Changes

- Maps MiniMax M3.1 Flash and M4 so they can run on the Pi runtime.
- Maps Gemini 4 Neon, Kimi K3.1 Pro, DeepSeek V4 Flash and DeepSeek V4 Flash Vision Exp so they can run on the Pi runtime.

## 1.0.10

### Patch Changes

- Maps gpt-6.2-sol and gpt-6.2-astra to Pi's OpenAI provider.

## 1.0.9

### Patch Changes

- Maps gemini-4-hydrogen to Pi's google provider so the runtime resolves it without fuzzy matching.

## 1.0.8

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.0.7

### Patch Changes

- Routes the gpt-6.1-terra catalog id through the Pi runtime model map.

## 1.0.5

### Patch Changes

- Maps kimi-k3.1-pro-highspeed to its native moonshotai id for Pi runs.

## 1.0.3

### Patch Changes

- 058f49c: Maps the new Gemini 4 Argon catalog id to its fully qualified Pi model id.

## 1.0.2

### Patch Changes

- cd92621: Maps the claude-haiku-5-5 catalog id to its Anthropic pi model id.

## 1.0.1

### Patch Changes

- 7a007e2: Agent runs validate caller input before any exec (https GitHub repo URL, GitHub token shape, bare-hostname allowlist entries), authenticate the clone through an in-sandbox git credential helper so the token never rides the clone URL or git argv, probe every allowlisted egress host plus a blocked canary, and refuse sandbox providers that cannot enforce per-run egress.

## 1.0.0

### Major Changes

- Adds @molecule/api-agent-runtime-pi, a Pi coding-agent runtime for @molecule/api-agent-run that runs unattended tasks on any Pi-supported model provider in an ephemeral sandbox and returns a patch.
