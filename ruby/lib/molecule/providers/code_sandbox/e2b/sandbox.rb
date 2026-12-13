# frozen_string_literal: true

require_relative 'egress'
require_relative 'errors'
require_relative 'sandbox_archive'
require_relative 'sandbox_files'
require_relative 'sandbox_process'
require_relative 'sandbox_spawn'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Live E2B sandbox handle implementing Molecule's Sandbox contract.
        class Sandbox
          include SandboxProcess
          include SandboxSpawn
          include SandboxFiles
          include SandboxArchive

          attr_reader :id, :status, :preview_url

          def initialize(sbx, client, opts = {})
            @sbx = sbx
            @id = Dispatch.read_attr(sbx, :sandboxId, :sandbox_id).to_s
            @client = client
            @preview_port = opts.fetch(:preview_port)
            @timeout_ms = opts.fetch(:timeout_ms)
            init_runtime_opts(opts)
            @status = 'running'
            @preview_url = get_preview_url
          end

          def get_preview_url(port = nil)
            "https://#{Dispatch.invoke(@sbx, %i[get_host getHost], port || @preview_port)}"
          end

          def start = wake
          def stop = sleep

          def sleep
            hibernate
            nil
          end

          def wake
            resume
            nil
          end

          def hibernate
            paused = call { |sbx| invoke_pause(sbx) }
            @status = 'sleeping'
            outcome = { processesPreserved: true, mechanism: 'pause' }
            outcome[:detail] = 'the sandbox was already paused' if paused == false
            outcome
          end

          def resume
            @sbx = @snapshot_gate.after_snapshots(@id) do
              Dispatch.invoke(@client, %i[connect], @id, { timeoutMs: @timeout_ms })
            end
            @status = 'running'
            @preview_url = get_preview_url
            { processesPreserved: true, mechanism: 'resume' }
          end

          def keep_alive(duration_ms)
            call { |sbx| Dispatch.invoke(sbx, %i[set_timeout setTimeout], duration_ms) }
            nil
          end

          def apply_network(allow_out, options = {})
            norm = Dispatch.normalize_hash(options)
            call { |sbx| apply_network_to_sbx(sbx, Array(allow_out), norm) }
            nil
          end

          private

          def init_runtime_opts(opts)
            @snapshot_gate = opts[:snapshot_gate] || SnapshotGate.default
            @settle_probe_ms = opts[:settle_probe_ms] || SandboxProcess::SETTLE_PROBE_MS
            @exit_report_grace_ms = opts[:exit_report_grace_ms] || SandboxProcess::EXIT_REPORT_GRACE_MS
            @clock = opts[:clock] || -> { Time.now.to_f }
          end

          def call = @snapshot_gate.after_snapshots(@id) { yield @sbx }
          def now_ms = (@clock.call * 1000).to_i

          def invoke_pause(sbx)
            return Dispatch.invoke(sbx, %i[pause]) if Dispatch.supports?(sbx, :pause)
            return Dispatch.invoke(sbx, %i[beta_pause betaPause]) if Dispatch.supports?(sbx, :beta_pause, :betaPause)

            raise Error,
                  'hibernate: this e2b SDK build exposes neither pause() nor betaPause(); ' \
                  'the sandbox is still running'
          end

          def apply_network_to_sbx(sbx, allow_out, norm)
            return apply_open_network(sbx) if norm[:open]
            return if allow_out.empty?

            unless Dispatch.supports?(sbx, :update_network, :updateNetwork)
              raise Error,
                    'e2b: this SDK build exposes no updateNetwork(), so the egress allow-list ' \
                    "(#{allow_out.join(', ')}) CANNOT be applied — refusing to report success for a " \
                    'sandbox whose outbound traffic is still unrestricted'
            end
            Dispatch.invoke(sbx, %i[update_network updateNetwork], Egress.deny_by_default(allow_out))
          end

          def apply_open_network(sbx)
            unless Dispatch.supports?(sbx, :update_network, :updateNetwork)
              raise Error,
                    'e2b: this SDK build exposes no updateNetwork(), so the public-internet policy ' \
                    '(private ranges denied) CANNOT be applied — refusing to report success'
            end
            Dispatch.invoke(sbx, %i[update_network updateNetwork], Egress.public_internet_only)
          end
        end
      end
    end
  end
end
