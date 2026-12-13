# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # CRIU checkpoint suspend/resume with stop/start fallback reporting.
        module Hibernate
          UNSUPPORTED_RE = /\b501\b|not implemented|not supported|checkpoint.*disabled|experimental/i
          MISSING_RE = /no such (checkpoint|file)|does not exist|not found|\b404\b/i
          DEFAULT_FALLBACK_REASON = 'this host does not support CRIU checkpoints'
          COLD_START_DETAIL = 'started from a stopped state — no process tree was restored, ' \
                              'so anything launched inside the sandbox must be relaunched'
          RESUME_TIMEOUT_MS = 120_000

          module_function

          def checkpoint_name(container_id)
            "mol-hibernate-#{container_id[0, 12]}"
          end

          def checkpoint_unsupported?(message)
            UNSUPPORTED_RE.match?(message.to_s)
          end

          def hibernate_container(ctx, container_id)
            fallback_reason = try_checkpoint(ctx, container_id)
            return { processesPreserved: true, mechanism: 'checkpoint' } if fallback_reason == :ok

            Support.invoke_request(ctx[:request], "/containers/#{container_id}/stop", 'POST')
            { processesPreserved: false, mechanism: 'stop', detail: fallback_reason }
          end

          def try_checkpoint(ctx, container_id)
            return DEFAULT_FALLBACK_REASON unless ctx[:checkpoints][:supported]

            body = { CheckpointID: checkpoint_name(container_id), Exit: true }
            Support.invoke_request(ctx[:request], "/containers/#{container_id}/checkpoints", 'POST', body)
            :ok
          rescue StandardError => e
            handle_checkpoint_error(ctx, container_id, e)
          end

          def handle_checkpoint_error(ctx, container_id, error)
            msg = error.message.to_s
            return disable_checkpoints!(ctx, container_id, msg) if checkpoint_unsupported?(msg)

            Support.log_event(ctx, :warn, 'Checkpoint failed — falling back to stopping the sandbox',
                              { containerId: container_id, error: msg })
            "checkpoint failed: #{msg}"
          end

          def disable_checkpoints!(ctx, container_id, msg)
            ctx[:checkpoints][:supported] = false
            Support.log_event(ctx, :info,
                              'CRIU checkpoints are not available on this host — hibernating by stopping from now on',
                              { containerId: container_id, error: msg })
            DEFAULT_FALLBACK_REASON
          end

          def resume_container(ctx, container_id)
            return { processesPreserved: true, mechanism: 'restore' } if try_restore?(ctx, container_id)

            Support.invoke_request(ctx[:request], "/containers/#{container_id}/start", 'POST', nil,
                                   { timeout_ms: RESUME_TIMEOUT_MS })
            { processesPreserved: false, mechanism: 'start', detail: COLD_START_DETAIL }
          end

          def try_restore?(ctx, container_id)
            return false unless ctx[:checkpoints][:supported]

            name = checkpoint_name(container_id)
            path = "/containers/#{container_id}/start?checkpoint=#{Support.encode_component(name)}"
            Support.invoke_request(ctx[:request], path, 'POST', nil, { timeout_ms: RESUME_TIMEOUT_MS })
            delete_consumed_checkpoint(ctx, container_id, name)
            true
          rescue StandardError => e
            handle_restore_error(ctx, container_id, e)
            false
          end

          def delete_consumed_checkpoint(ctx, container_id, name)
            Support.invoke_request(ctx[:request], "/containers/#{container_id}/checkpoints/#{name}", 'DELETE')
          rescue StandardError => e
            Support.log_event(ctx, :warn,
                              'Could not delete a consumed checkpoint — the next resume may restore stale state',
                              { containerId: container_id, error: e })
          end

          def handle_restore_error(ctx, container_id, error)
            msg = error.message.to_s
            if checkpoint_unsupported?(msg)
              ctx[:checkpoints][:supported] = false
            elsif !MISSING_RE.match?(msg)
              Support.log_event(ctx, :warn, 'Checkpoint restore failed — starting the sandbox cold instead',
                                { containerId: container_id, error: msg })
            end
          end
        end
      end
    end
  end
end
