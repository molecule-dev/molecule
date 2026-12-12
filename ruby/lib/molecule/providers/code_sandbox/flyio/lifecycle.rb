# frozen_string_literal: true

require_relative 'ids'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Durable create-attempt journal constants and adapter supporting snake_case or camelCase journals.
        module Lifecycle
          ATTEMPT_STATES = %w[creating serving failed abandoned].freeze
          MACHINE_CREATE_OUTCOMES = %w[not-started pending rejected unknown accepted].freeze
          ACTIVE_MACHINE_STATES = %w[creating starting started restarting updating replacing migrated].freeze

          # Normalization and dynamic camelCase/snake_case method dispatch for JournalAdapter.
          module JournalDispatch
            private

            def invoke(snake, camel, *)
              name = @raw.respond_to?(snake) ? snake : camel
              @raw.public_send(name, *)
            end

            def accepts_block_arg?(method_name)
              params = @raw.method(method_name).parameters
              params.count { |t, _| %i[req opt].include?(t) } <= 1 || params.any? { |t, _| t == :block }
            end

            def normalize_attempt(raw)
              return nil unless raw.is_a?(Hash)

              base = raw.transform_keys(&:to_sym)
              base[:volumes] = Array(base[:volumes]).filter_map { |v| normalize_volume(v) }
              base[:addresses] = Array(base[:addresses]).filter_map do |a|
                a.is_a?(Hash) ? a.transform_keys(&:to_sym) : nil
              end
              base
            end

            def normalize_volume(raw)
              raw.is_a?(Hash) ? raw.transform_keys(&:to_sym) : nil
            end
          end

          # Wraps an application-supplied journal so either snake_case or camelCase method names work.
          class JournalAdapter
            include JournalDispatch

            attr_reader :raw

            def initialize(raw)
              @raw = raw
            end

            def with_lock? = @raw.respond_to?(:with_lock) || @raw.respond_to?(:withLock)
            def assert_create_allowed = invoke(:assert_create_allowed, :assertCreateAllowed)
            def begin_attempt(attempt) = invoke(:begin, :begin, attempt)
            def get(attempt_id) = normalize_attempt(invoke(:get, :get, attempt_id))
            def for_app(app_name) = Array(invoke(:for_app, :forApp, app_name)).map { |a| normalize_attempt(a) }

            def find_workspace(project_id, name)
              normalize_volume(invoke(:find_workspace, :findWorkspace, project_id, name))
            end

            def record_app_provenance(id, gen, out) = invoke(:record_app_provenance, :recordAppProvenance, id, gen, out)
            def record_volume(attempt_id, volume) = invoke(:record_volume, :recordVolume, attempt_id, volume)

            def mark_volume_workspace(id, name, workspace: true)
              invoke(:mark_volume_workspace, :markVolumeWorkspace, id, name, workspace)
            end

            def record_address(attempt_id, address) = invoke(:record_address, :recordAddress, attempt_id, address)
            def mark_machine_adopted(attempt_id) = invoke(:mark_machine_adopted, :markMachineAdopted, attempt_id)

            def record_machine_create_outcome(id, gen, out)
              invoke(:record_machine_create_outcome, :recordMachineCreateOutcome, id, gen, out)
            end

            def record_machine_observation(id, gen, mid)
              invoke(:record_machine_observation, :recordMachineObservation, id, gen, mid)
            end

            def record_machine_provenance(id, gen, mid)
              invoke(:record_machine_provenance, :recordMachineProvenance, id, gen, mid)
            end

            def mark_machine_create_failed(id, gen)
              invoke(:mark_machine_create_failed, :markMachineCreateFailed, id, gen)
            end

            def assert_generation(id, gen) = invoke(:assert_generation, :assertGeneration, id, gen)
            def retire(id, gen) = invoke(:retire, :retire, id, gen)
            def authorize_destruction(id, gen) = invoke(:authorize_destruction, :authorizeDestruction, id, gen)
            def reclaimable(cutoff) = Array(invoke(:reclaimable, :reclaimable, cutoff)).map { |a| normalize_attempt(a) }

            def mark_state(attempt_id, state, sandbox_id = nil)
              if sandbox_id.nil?
                invoke(:mark_state, :markState, attempt_id,
                       state)
              else
                invoke(:mark_state, :markState, attempt_id, state, sandbox_id)
              end
            end

            def with_lock(attempt, &block)
              name = @raw.respond_to?(:with_lock) ? :with_lock : :withLock
              if accepts_block_arg?(name)
                @raw.public_send(name, attempt,
                                 &block)
              else
                @raw.public_send(name, attempt, block)
              end
            end

            def forget(attempt_id, generation = nil)
              generation.nil? ? invoke(:forget, :forget, attempt_id) : invoke(:forget, :forget, attempt_id, generation)
            end
          end
        end

        # Authoritative absence checks and legacy resource journaling helpers.
        module LifecycleGuards
          private

          def assert_failed_machine_sweepable(intent, signal)
            assert_resolved_ownership!(intent)
            live = read_attempt_app_state(intent[:appName], signal)
            Support.check_aborted!(signal)
            return if live[:appGone]

            assert_no_live_sweep_conflicts!(intent, live)
          end

          def assert_resolved_ownership!(intent)
            app_unresolved = intent[:appCreatedByAttemptId] == intent[:attemptId] && intent[:appCreateResolved] != true
            vol_unresolved = intent[:volumes].any? { |v| v[:resolved] != true }
            addr_unresolved = intent[:addresses].any? { |a| !a[:resolved] }
            return unless app_unresolved || vol_unresolved || addr_unresolved

            raise "Fly create attempt \"#{intent[:attemptId]}\" still has unresolved ownership"
          end

          def assert_no_live_sweep_conflicts!(intent, live)
            if app_per_project? && !live[:machines].empty?
              raise "Fly app \"#{intent[:appName]}\" still has Machines; failed-create sweep is KEEP"
            end

            vol_ids = intent[:volumes].filter_map { |v| v[:id] }.to_set
            assert_machines_not_mounting!(live[:machines], vol_ids)
            assert_volumes_unattached!(live[:volumes], vol_ids)
          end

          def assert_machines_not_mounting!(machines, vol_ids)
            machines.each do |machine|
              next unless Array(machine.dig(:config, :mounts)).any? { |m| m[:volume] && vol_ids.include?(m[:volume]) }

              raise "Fly Machine \"#{machine[:id]}\" still references a failed-create volume; sweep is KEEP"
            end
          end

          def assert_volumes_unattached!(volumes, vol_ids)
            volumes.each do |volume|
              next unless vol_ids.include?(volume[:id]) && volume[:attached_machine_id]

              raise "Fly volume \"#{volume[:id]}\" is still attached to " \
                    "\"#{volume[:attached_machine_id]}\"; sweep is KEEP"
            end
          end

          def assert_authoritative_forget(intent, signal, settled, app_state)
            assert_contained_absent!(intent, signal, settled) unless app_state[:settled]
            if intent[:addresses].any? { |a| !a[:resolved] || a[:owned] }
              raise "Fly addresses for attempt \"#{intent[:attemptId]}\" are not settled; KEEP"
            end
            return unless app_state[:required] && !app_state[:settled]

            raise "Fly app \"#{intent[:appName]}\" has no authoritative absence result; KEEP"
          end

          def assert_contained_absent!(intent, signal, settled)
            assert_machine_authoritatively_absent!(intent, signal, settled[:machineIds])
            assert_volumes_authoritatively_absent!(intent, signal, settled[:volumeIds])
          end

          def assert_machine_authoritatively_absent!(intent, signal, settled_machines)
            if unresolved_machine_identity?(intent)
              raise "Fly Machine identity for attempt \"#{intent[:attemptId]}\" is unresolved; forgetting is KEEP"
            end

            machine_id = recorded_machine_id(intent)
            return unless machine_id && !settled_machines.include?(machine_id)

            machine = request_for_destruction("/apps/#{intent[:appName]}/machines/#{machine_id}", { null_on: [404] },
                                              signal)
            return unless machine

            raise "Fly Machine \"#{machine_id}\" for attempt \"#{intent[:attemptId]}\" still exists; forgetting is KEEP"
          end

          def assert_volumes_authoritatively_absent!(intent, signal, settled_volumes)
            intent[:volumes].each { |vol| assert_single_volume_absent!(intent, vol, signal, settled_volumes) }
          end

          def assert_single_volume_absent!(intent, volume, signal, settled_volumes)
            if volume[:resolved] != true
              raise "Fly volume \"#{volume[:id] || volume[:name]}\" for attempt \"#{intent[:attemptId]}\" " \
                    'is unresolved; forgetting is KEEP'
            end
            return unless volume[:id] && !settled_volumes.include?(volume[:id])

            live = request_for_destruction("/apps/#{intent[:appName]}/volumes/#{volume[:id]}", { null_on: [404] },
                                           signal)
            return unless live

            raise "Fly volume \"#{volume[:id]}\" for attempt \"#{intent[:attemptId]}\" still exists; forgetting is KEEP"
          end
        end

        # Legacy resource adoption into durable journal records before destruction.
        module LegacyJournaling
          private

          def journal_legacy_machine(app, machine, fallback_project_id = nil)
            journal = journal_adapter || raise('Legacy Machine adoption requires its durable journal')
            project_id = infer_legacy_project_id(app, machine, fallback_project_id)
            unless project_id
              raise "Refusing to destroy legacy Machine \"#{machine[:id]}\" without its project identity"
            end

            adopt_or_create_legacy_attempt(journal, app, machine, project_id)
          end

          def infer_legacy_project_id(app, machine, fallback_project_id)
            meta = machine.dig(:config, :metadata) || {}
            key = "#{@metadata_prefix}.projectId"
            explicit = meta[key.to_sym] || meta[key] || fallback_project_id
            return explicit if explicit || !app_per_project?

            infer_project_id_from_app_name(app)
          end

          def infer_project_id_from_app_name(app)
            prefix = "#{app_prefix}-"
            return nil unless app.start_with?(prefix)

            candidate = app[prefix.length..]
            !candidate.empty? && Ids.app_name_for_project(app_prefix, candidate) == app ? candidate : nil
          end

          def adopt_or_create_legacy_attempt(journal, app, machine, project_id)
            sandbox_id = "#{app}:#{machine[:id]}"
            attempt_id = "legacy:#{sandbox_id}"
            existing = journal.get(attempt_id)
            return repair_existing_legacy(journal, existing, attempt_id, sandbox_id) if existing

            meta = machine.dig(:config, :metadata) || {}
            owner_id = meta[:'molecule.production'] || meta['molecule.production'] || project_id
            journal.begin_attempt(attemptId: attempt_id, projectId: project_id, ownerProjectId: owner_id,
                                  appName: app, state: 'serving', sandboxId: sandbox_id, machineAdopted: true)
            journal.get(attempt_id) || raise("Could not persist legacy ownership for \"#{sandbox_id}\"")
          end

          def repair_existing_legacy(journal, existing, attempt_id, sandbox_id)
            journal.mark_machine_adopted(attempt_id)
            if existing[:sandboxId]
              return journal.get(attempt_id) || raise("Could not persist legacy ownership for \"#{sandbox_id}\"")
            end

            state = existing[:state] == 'creating' ? 'serving' : existing[:state]
            journal.mark_state(attempt_id, state, sandbox_id)
            repaired = journal.get(attempt_id)
            repaired&.dig(:sandboxId) ? repaired : raise("Could not repair legacy ownership for \"#{sandbox_id}\"")
          end

          def journal_legacy_app(app, project_id)
            journal = journal_adapter || raise('Legacy app adoption requires its durable journal')
            attempt_id = "legacy:#{app}:app"
            existing = journal.get(attempt_id)
            return existing if existing

            journal.begin_attempt(attemptId: attempt_id, projectId: project_id, appName: app)
            journal.mark_state(attempt_id, 'serving')
            journal.get(attempt_id) || raise("Could not persist legacy ownership for app \"#{app}\"")
          end
        end

        # Shared lock-fencing and live-state reads for create attempts.
        module LifecycleHelpers
          include LifecycleGuards
          include LegacyJournaling

          private

          def journal_adapter
            raw = cfg(:createAttemptJournal, :create_attempt_journal)
            return nil unless raw

            @journal_adapter ||= raw.is_a?(Lifecycle::JournalAdapter) ? raw : Lifecycle::JournalAdapter.new(raw)
          end

          def request_for_attempt(attempt, path, options)
            Support.check_aborted!(attempt[:signal])
            journal_adapter&.assert_generation(attempt[:attemptId], attempt[:generation])
            Support.check_aborted!(attempt[:signal])
            result = @client.request(path, **options, signal: attempt[:signal])
            Support.check_aborted!(attempt[:signal])
            journal_adapter&.assert_generation(attempt[:attemptId], attempt[:generation])
            result
          end

          def delete_retired(intent, generation, path, signal)
            journal = journal_adapter || raise('Retired deletion requires its durable create-attempt journal')
            journal.authorize_destruction(intent[:attemptId], generation)
            request_for_destruction(path, { method: 'DELETE', null_on: [404] }, signal)
          end

          def request_for_destruction(path, options, signal)
            Support.check_aborted!(signal)
            @client.request(path, **options, signal:)
          end

          def read_attempt_app_state(app, signal)
            machines = request_for_destruction("/apps/#{app}/machines", { null_on: [404] }, signal)
            volumes = request_for_destruction("/apps/#{app}/volumes", { null_on: [404] }, signal)
            if machines.is_a?(Array) && volumes.is_a?(Array)
              active_vols = volumes.reject { |v| %w[destroyed destroying].include?(v[:state]) }
              return { appGone: false, machines:, volumes: active_vols }
            end

            existing = request_for_destruction("/apps/#{app}", { null_on: [404] }, signal)
            raise "Fly app \"#{app}\" exists but its live-state listing failed" if existing

            { appGone: true, machines: [], volumes: [] }
          end

          def recorded_machine_id(intent)
            return intent[:machineId] if intent[:machineId] && !intent[:machineId].to_s.empty?

            sandbox_id = intent[:sandboxId].to_s
            prefix = "#{intent[:appName]}:"
            return nil unless sandbox_id.start_with?(prefix)

            suffix = sandbox_id[prefix.length..]
            suffix.empty? ? nil : suffix
          end

          def unresolved_machine_identity?(intent)
            return false if recorded_machine_id(intent)

            legacy_unknown_identity?(intent) ||
              %w[pending unknown accepted].include?(intent[:machineCreateOutcome]) ||
              intent[:machineAdopted] == true
          end

          def legacy_unknown_identity?(intent)
            intent[:machineCreateOutcome].nil? && intent[:machineCreateFailed] != true && !intent[:machineAdopted]
          end
        end
      end
    end
  end
end
