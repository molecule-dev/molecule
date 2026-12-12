# frozen_string_literal: true

require_relative '../../secrets'
require_relative 'e2b/egress'
require_relative 'e2b/errors'
require_relative 'e2b/http_client'
require_relative 'e2b/http_sandbox'
require_relative 'e2b/provider'
require_relative 'e2b/provider_helpers'
require_relative 'e2b/provider_lifecycle'
require_relative 'e2b/provider_passive'
require_relative 'e2b/provider_templates'
require_relative 'e2b/provider_volumes'
require_relative 'e2b/sandbox'
require_relative 'e2b/sandbox_archive'
require_relative 'e2b/sandbox_files'
require_relative 'e2b/sandbox_process'
require_relative 'e2b/sandbox_spawn'
require_relative 'e2b/sdk_adapter'
require_relative 'e2b/snapshot_gate'

Molecule::Secrets.register_package('@molecule/api-code-sandbox-e2b')

module Molecule
  module Providers
    module CodeSandbox
      # E2B (e2b.dev) Firecracker microVM code-sandbox provider (@molecule/api-code-sandbox-e2b).
      module E2B
        E2BSandboxProvider = Provider
        E2BSandbox = Sandbox

        DEFAULT_SPAWN_TIMEOUT_MS = SandboxSpawn::DEFAULT_SPAWN_TIMEOUT_MS
        DEFAULT_PTY_TIMEOUT_MS = SandboxSpawn::DEFAULT_PTY_TIMEOUT_MS
        SETTLE_PROBE_MS = SandboxProcess::SETTLE_PROBE_MS
        EXIT_REPORT_GRACE_MS = SandboxProcess::EXIT_REPORT_GRACE_MS
        EXIT_CODE_UNKNOWN = SandboxProcess::EXIT_CODE_UNKNOWN
        EXPORT_READ_TIMEOUT_MS = SandboxFiles::EXPORT_READ_TIMEOUT_MS
        IMPORT_PIECE_BYTES = SandboxFiles::IMPORT_PIECE_BYTES
        SNAPSHOT_WAIT_MS = SnapshotGate::SNAPSHOT_WAIT_MS

        class << self
          def create_provider(config = {}, client_override = nil, **)
            Provider.new(config, client_override, **)
          end

          def new(config = {}, client_override = nil, **)
            Provider.new(config, client_override, **)
          end

          def provider
            @provider ||= create_provider
          end

          def reset_provider!
            @provider = nil
          end

          def classify_egress_probe(codes = nil, **kwargs)
            input = codes.is_a?(Hash) ? codes.merge(kwargs) : kwargs
            Egress.classify_egress_probe(input)
          end

          def e2b_passive_sandbox_class(sdk_sandbox)
            SdkAdapter.e2b_passive_sandbox_class(sdk_sandbox)
          end

          def snapshots_settled(sandbox_id, timeout_ms: nil)
            SnapshotGate.default.snapshots_settled(sandbox_id, timeout_ms:)
          end

          def after_snapshots(sandbox_id, timeout_ms: nil, &)
            SnapshotGate.default.after_snapshots(sandbox_id, timeout_ms:, &)
          end

          def observe_snapshot_listing(&)
            SnapshotGate.default.observe_snapshot_listing(&)
          end

          def with_snapshot_gate(sandbox_id, timeout_ms: nil, &)
            SnapshotGate.default.with_snapshot_gate(sandbox_id, timeout_ms:, &)
          end

          def shell_quote(value) = Dispatch.shell_quote(value)
          def bare_snapshot_name(snapshot) = Dispatch.bare_snapshot_name(snapshot)
        end
      end
    end
  end
end
