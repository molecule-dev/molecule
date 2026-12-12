# frozen_string_literal: true

require_relative 'api'
require_relative 'ids'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Durable journal recording helpers for Fly volume adoption, creation, and rejection.
        module VolumeJournalRecords
          private

          def record_adopted_volume(attempt, bound, vol_id, name)
            journal_adapter&.record_volume(
              attempt[:attemptId],
              bound.merge(id: vol_id, logicalName: name, workspace: true, resolved: true,
                          createdByAttemptId: nil, adoptedByAttemptId: attempt[:attemptId])
            )
          end

          def record_pending_volume(attempt, attempt_name, name)
            journal_adapter&.record_volume(
              attempt[:attemptId],
              { name: attempt_name, logicalName: name, workspace: true,
                resolved: false, createdByAttemptId: attempt[:attemptId] }
            )
          end

          def record_created_volume(attempt, attempt_name, name, created)
            journal_adapter&.record_volume(
              attempt[:attemptId],
              { id: created[:id], name: attempt_name, logicalName: name, workspace: false, resolved: true,
                createdByAttemptId: created[:accepted] ? attempt[:attemptId] : nil,
                adoptedByAttemptId: created[:accepted] ? nil : attempt[:attemptId] }
            )
          end

          def mark_definite_volume_rejection(app, name, attempt_name, attempt, error)
            return unless error.method.upcase == 'POST' && error.path == "/apps/#{app}/volumes" &&
                          error.status.between?(400, 499) && ![409, 422].include?(error.status)

            journal_adapter&.record_volume(
              attempt[:attemptId],
              { name: attempt_name, logicalName: name, workspace: false, resolved: true }
            )
          end
        end

        # App-scoped Fly volume lookup, adoption, and safe non-replaying creation.
        module VolumeProvisioning
          include VolumeJournalRecords

          CREATE_RECONCILE_ATTEMPTS = 3

          private

          def ensure_volume(app, project_id, name, attempt, volume_opts)
            bound = journal_adapter&.find_workspace(project_id, name)
            return adopt_bound_workspace(app, name, attempt, bound) if bound&.dig(:id)

            durable_name = Ids.workspace_volume_name(name)
            existing = find_volume(app, durable_name, attempt[:signal])
            return adopt_legacy_workspace(name, durable_name, attempt, existing) if existing

            provision_attempt_volume(app, name, attempt, volume_opts)
          end

          def adopt_bound_workspace(app, name, attempt, bound)
            existing = find_live_volume_by_id!(app, bound[:id], attempt[:signal])
            record_adopted_volume(attempt, bound, existing[:id], name)
            { id: existing[:id], name: bound[:name], workspace: true }
          end

          def find_live_volume_by_id!(app, vol_id, signal)
            volumes = @client.request("/apps/#{app}/volumes", signal:)
            found = Array(volumes).find { |v| v[:id] == vol_id && !%w[destroyed destroying].include?(v[:state]) }
            return found if found

            raise "Durable workspace volume \"#{vol_id}\" cannot be read; refusing to replace it"
          end

          def adopt_legacy_workspace(name, durable_name, attempt, existing)
            journal_adapter&.record_volume(
              attempt[:attemptId],
              { id: existing[:id], name: durable_name, logicalName: name, workspace: true,
                resolved: true, adoptedByAttemptId: attempt[:attemptId] }
            )
            { id: existing[:id], name: durable_name, workspace: true }
          end

          def provision_attempt_volume(app, name, attempt, volume_opts)
            attempt_name = Ids.volume_name(name, attempt[:attemptId])
            record_pending_volume(attempt, attempt_name, name)
            created = create_fresh_volume(app, attempt_name, attempt, volume_opts)
            record_created_volume(attempt, attempt_name, name, created)
            { id: created[:id], name: attempt_name, workspace: false }
          rescue FlyApiError => e
            mark_definite_volume_rejection(app, name, attempt_name, attempt, e)
            raise
          end

          def create_fresh_volume(app, fly_name, attempt, volume_opts)
            state = { adopted: false }
            body = { name: fly_name, region: volume_opts[:region], size_gb: volume_opts[:size_gb],
                     encrypted: true, compute: volume_opts[:compute] }
            reconcile = ->(err) { reconcile_ambiguous_volume(app, fly_name, attempt, state, err) }
            created = request_for_attempt(attempt, "/apps/#{app}/volumes", { method: 'POST', body:, reconcile: })
            raise_missing_volume_id!(fly_name) unless created&.dig(:id)

            { id: created[:id], accepted: !state[:adopted] }
          end

          def reconcile_ambiguous_volume(app, fly_name, attempt, state, error)
            return nil if error.status != 0 && error.status < 500

            found = lookup_created_volume(app, fly_name, attempt)
            if found
              state[:adopted] = true
              return found
            end
            raise CausedError.new("Fly volume create \"#{fly_name}\" has an unknown outcome; refusing to replay it",
                                  cause: error)
          end

          def lookup_created_volume(app, fly_name, attempt)
            (1..CREATE_RECONCILE_ATTEMPTS).each do |lookup|
              existing = find_volume(app, fly_name, attempt[:signal])
              return existing if existing

              @client.sleep(Api.retry_delay_ms(lookup)) if lookup < CREATE_RECONCILE_ATTEMPTS
            end
            nil
          end

          def raise_missing_volume_id!(fly_name)
            raise Support.translate('codeSandbox.flyio.error.volumeCreateFailed', { name: fly_name },
                                    default: 'Fly volume "{{name}}" was created but the API returned no id.')
          end

          def find_volume(app, fly_name, signal = nil)
            volumes = @client.request("/apps/#{app}/volumes", null_on: [404], signal:)
            return nil unless volumes.is_a?(Array)

            volumes.find { |v| v[:name] == fly_name && !%w[destroyed destroying].include?(v[:state]) }
          end
        end
      end
    end
  end
end
