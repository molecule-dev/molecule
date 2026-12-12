# frozen_string_literal: true

require_relative 'errors'
require_relative 'sandbox'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Lifecycle helper mixin (create, connect, lookup, destroy, egress probe setup) for E2B::Provider.
        module ProviderLifecycle
          private

          def create_sandbox(config, on_timeout)
            client_ref = client
            norm = Dispatch.normalize_hash(config)
            validate_volume_mount!(norm)
            template_id = Dispatch.pick_opt(norm, :templateId, :template_id, default: @template_id)
            sbx = Dispatch.invoke(client_ref, %i[create], template_id, build_create_opts(norm, on_timeout))
            remember_read_handle(sbx)
            finalize_created_sandbox(build_sandbox(sbx, client_ref))
          end

          def finalize_created_sandbox(handle)
            apply_default_network!(handle)
            handle
          end

          def build_sandbox(sbx, client_ref)
            Sandbox.new(
              sbx, client_ref,
              preview_port: @default_preview_port, timeout_ms: @default_timeout_ms,
              snapshot_gate: @snapshot_gate, settle_probe_ms: @settle_probe_ms,
              exit_report_grace_ms: @exit_report_grace_ms, clock: @clock
            )
          end

          def apply_default_network!(handle)
            return if @default_allow_out.empty?

            handle.apply_network(@default_allow_out)
          rescue StandardError => e
            cleanup_failed_network_sandbox(handle.id, e)
            raise
          end

          def cleanup_failed_network_sandbox(id, original_error)
            destroy(id)
          rescue StandardError => e
            raise Error,
                  "E2B sandbox #{id} was created but its egress policy failed to apply, and destroying it " \
                  "failed too — it is orphaned: #{e.message}",
                  cause: original_error
          end

          def connect_handle(id, reset_deadline)
            client_ref = client
            sbx = @snapshot_gate.after_snapshots(id) { invoke_connect(client_ref, id, reset_deadline) }
            remember_read_handle(sbx)
            build_sandbox(sbx, client_ref)
          rescue StandardError => e
            return nil if Dispatch.not_found?(client_ref, e)

            raise
          end

          def invoke_connect(client_ref, id, reset_deadline)
            return Dispatch.invoke(client_ref, %i[connect], id, { timeoutMs: @default_timeout_ms }) if reset_deadline

            Dispatch.invoke(client_ref, %i[connect], id)
          end

          def fetch_info_or_nil(client_ref, id)
            @snapshot_gate.after_snapshots(id) { Dispatch.invoke(client_ref, %i[get_info getInfo], id) }
          rescue StandardError => e
            return nil if Dispatch.not_found?(client_ref, e)

            raise
          end

          def resolve_list_item(client_ref, item, snapshot_ids)
            sid = Dispatch.read_attr(item, :sandboxId, :sandbox_id)
            if Dispatch.read_attr(item, :state) == 'paused'
              return nil unless snapshot_ids.include?(sid) && Dispatch.supports?(client_ref, :get_info, :getInfo)
              return nil unless describe(sid)&.dig(:status) == 'running'
            end
            connect_handle(sid, false)
          end

          def descriptor_for_item(client_ref, item)
            sid = Dispatch.read_attr(item, :sandboxId, :sandbox_id)
            return describe(sid) if Dispatch.supports?(client_ref, :get_info, :getInfo)

            mounts = Array(Dispatch.read_attr(item, :volumeMounts, :volume_mounts))
            {
              id: sid, projectId: nil, status: Dispatch.to_core_status(Dispatch.read_attr(item, :state)),
              labels: {}, createdAt: nil, startedAt: nil, templateRef: Dispatch.read_attr(item, :name),
              volumeName: mounts.first ? Dispatch.read_attr(mounts.first, :name) : nil, ports: []
            }
          end

          def destroy_via_connect(client_ref, id)
            sbx = @snapshot_gate.after_snapshots(id) { connect_for_destroy(client_ref, id) }
            @snapshot_gate.after_snapshots(id) { Dispatch.invoke(sbx, %i[kill]) } if sbx
            nil
          end

          def connect_for_destroy(client_ref, id)
            Dispatch.invoke(client_ref, %i[connect], id, {})
          rescue StandardError
            nil
          end

          def create_egress_probe_sandbox
            create_sandbox({ projectId: "egress-probe-#{(@clock.call * 1000).to_i}", env: {} }, 'kill')
          rescue StandardError => e
            {
              state: 'inconclusive',
              detail: "Could not create a probe sandbox: #{e.message}",
              remediation: 'Check E2B_API_KEY and account capacity.'
            }
          end
        end
      end
    end
  end
end
