# frozen_string_literal: true

require_relative 'flycast'
require_relative 'lifecycle'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Legacy mount/route adoption and observed-machine sibling verification for AttemptSettlement.
        module SettlementLegacyAdoption
          private

          def adopt_legacy_resources(intent, machine, live)
            return unless intent[:attemptId].start_with?('legacy:')

            adopt_legacy_mounts(intent, machine, live)
            adopt_legacy_routes(intent, machine)
          end

          def adopt_legacy_mounts(intent, machine, live)
            logical = machine.dig(:config, :metadata, :"#{@provider.send(:metadata_prefix)}.volumeName")
            Array(machine.dig(:config, :mounts)).each do |mount|
              record_legacy_mount(intent, mount[:volume], logical, live[:volumes]) if mount[:volume]
            end
          end

          def record_legacy_mount(intent, vol_id, logical, live_volumes)
            return if intent[:volumes].any? { |v| v[:id] == vol_id }

            listed = live_volumes.find { |v| v[:id] == vol_id }
            vol = { id: vol_id, name: listed ? listed[:name] : vol_id,
                    workspace: false, resolved: true, adoptedByAttemptId: intent[:attemptId] }
            vol[:logicalName] = logical if logical
            @journal.record_volume(intent[:attemptId], vol)
          end

          def adopt_legacy_routes(intent, machine)
            raw = machine.dig(:config, :metadata,
                              :"#{@provider.send(:metadata_prefix)}.#{Flycast::PRIVATE_ROUTES_METADATA_SUFFIX}")
            network = @provider.send(:network_for, intent[:appName])
            Flycast.decode_private_routes(raw).each do |target_app, ip|
              next if route_already_recorded?(intent, target_app, network, ip)

              valid = @provider.send(:private_route_matches_network?, target_app, ip, network, @signal)
              @journal.record_address(intent[:attemptId], { targetApp: target_app, network: network || intent[:appName],
                                                            ip:, owned: valid, resolved: valid })
            end
          end

          def route_already_recorded?(intent, target_app, network, ip)
            intent[:addresses].any? do |a|
              a[:targetApp] == target_app && a[:network] == network && a[:ip] == ip && a[:resolved]
            end
          end

          def assert_observed_machine_unreferenced!(intent, machine_id)
            return if intent[:machineCreatedByAttemptId] == intent[:attemptId]

            siblings = @journal.for_app(intent[:appName])
            Support.check_aborted!(@signal)
            conflict = siblings.find do |c|
              c[:attemptId] != intent[:attemptId] && c[:state] != 'abandoned' &&
                @provider.send(:recorded_machine_id, c) == machine_id
            end
            return unless conflict

            raise "Fly Machine \"#{machine_id}\" is still referenced by #{conflict[:state]} attempt " \
                  "\"#{conflict[:attemptId]}\"; observed retirement is KEEP"
          end
        end

        # Machine lookup and deletion phase for AttemptSettlement.
        module SettlementMachinePhase
          include SettlementLegacyAdoption

          private

          def own_machine(machines, intent)
            recorded_id = @provider.send(:recorded_machine_id, intent)
            return machines.find { |m| m[:id] == recorded_id } if recorded_id
            return nil if @opts[:recorded_only]

            find_unrecorded_machine(machines, intent)
          end

          def find_unrecorded_machine(machines, intent)
            find_by_attempt_metadata(machines, intent) || find_legacy_sandbox_machine(machines, intent)
          end

          def find_by_attempt_metadata(machines, intent)
            meta_key = :"#{@provider.send(:metadata_prefix)}.createAttempt"
            machines.find do |m|
              m[:name] == intent[:attemptId] || m.dig(:config, :metadata, meta_key) == intent[:attemptId]
            end
          end

          def find_legacy_sandbox_machine(machines, intent)
            return nil unless intent[:attemptId].start_with?('legacy:') && intent[:sandboxId]

            prefix = "#{intent[:appName]}:"
            return nil unless intent[:sandboxId].start_with?(prefix)

            machines.find { |m| m[:id] == intent[:sandboxId][prefix.length..] }
          end

          def adopt_observed_machine(intent, live)
            observed = own_machine(@opts[:observed_machines], intent)
            return intent unless observed

            adopt_legacy_resources(fresh!, observed, live)
            fresh!
          end

          def locate_machine(intent, live)
            found = own_machine(live[:machines], intent)
            return found if found
            return nil if !@opts[:forget] || @opts[:may_delete_app]

            read_recorded_machine(intent)
          end

          def read_recorded_machine(intent)
            id = @provider.send(:recorded_machine_id, intent)
            return nil unless id

            @provider.send(:request_for_destruction, "/apps/#{intent[:appName]}/machines/#{id}",
                           { null_on: [404] }, @signal)
          end

          def record_discovered_machine(intent, machine)
            return intent unless machine && !@provider.send(:recorded_machine_id, intent)

            @journal.record_machine_observation(intent[:attemptId], @generation, machine[:id])
            fresh!
          end

          def handle_machine_phase?(intent, machine)
            validate_machine_deletion_authority!(intent, machine, 'has no matching accepted-POST provenance')
            return false if machine_protected?(intent, machine)
            return true unless machine

            delete_live_machine_if_present?
          end

          def validate_machine_deletion_authority!(intent, machine, reason)
            return unless machine

            if @opts[:automatic] && (intent[:machineCreatedByAttemptId] != intent[:attemptId] ||
                                     intent[:machineId] != machine[:id])
              raise "Fly Machine \"#{machine[:id]}\" for attempt \"#{intent[:attemptId]}\" #{reason}; KEEP"
            end
            return unless @opts[:failed_sweep]

            raise "Fly Machine \"#{machine[:id]}\" appeared during failed-create sweep; KEEP"
          end

          def machine_protected?(intent, machine)
            return false unless !@opts[:retire] && machine

            state = machine[:state] || 'created'
            Lifecycle::ACTIVE_MACHINE_STATES.include?(state) || intent[:volumes].any? { |v| v[:workspace] }
          end

          def delete_live_machine_if_present?
            intent = fresh!
            live = read_live(intent)
            current = locate_machine(intent, live)
            return true unless current

            validate_machine_deletion_authority!(intent, current, 'lost accepted-POST provenance before deletion')
            return false if machine_protected?(intent, current)

            execute_machine_delete(intent, current, live)
            true
          end

          def execute_machine_delete(intent, current, live)
            adopt_legacy_resources(intent, current, live)
            intent = fresh!
            assert_observed_machine_unreferenced!(intent, current[:id])
            @provider.send(:delete_retired, intent, @generation,
                           "/apps/#{intent[:appName]}/machines/#{current[:id]}?force=true", @signal)
            @released_machines.add(current[:id])
            nil
          end
        end

        # Volume settlement phase for AttemptSettlement.
        module SettlementVolumePhase
          private

          def settle_volumes(intent)
            intent[:volumes].each { |recorded| settle_one_volume(recorded) }
          end

          def settle_one_volume(recorded)
            intent = fresh!
            vol = find_volume_intent(intent, recorded)
            return if skip_volume_intent?(vol)

            live = read_live(intent)
            return if live[:appGone]

            settle_live_volume(intent, vol, live)
          end

          def skip_volume_intent?(vol) = vol.nil? || (vol[:resolved] == true && !vol[:id])

          def settle_live_volume(intent, vol, live)
            intent, vol = resolve_volume_intent(intent, vol, live)
            assert_volume_provenance!(intent, vol, 'has no matching accepted-POST provenance')
            delete_live_volume(vol[:id]) if vol&.dig(:id) && (@opts[:retire] || !vol[:workspace])
          end

          def find_volume_intent(intent, recorded)
            intent[:volumes].find { |c| c[:name] == recorded[:name] || (recorded[:id] && c[:id] == recorded[:id]) }
          end

          def resolve_volume_intent(intent, vol, live)
            return [intent, vol] if vol[:id]

            raise_unrecorded_volume!(intent, vol) if @opts[:recorded_only]

            discovered = discover_unique_volume!(vol[:name], live[:volumes])
            @journal.record_volume(intent[:attemptId],
                                   vol.merge(id: discovered[:id], resolved: true,
                                             createdByAttemptId: nil, adoptedByAttemptId: intent[:attemptId]))
            updated = fresh!
            [updated, updated[:volumes].find { |c| c[:id] == discovered[:id] }]
          end

          def raise_unrecorded_volume!(intent, vol)
            raise "Fly volume \"#{vol[:name]}\" for attempt \"#{intent[:attemptId]}\" has no exact durable ID; " \
                  'refusing discovery during explicit retirement'
          end

          def discover_unique_volume!(name, live_volumes)
            matches = live_volumes.select { |c| c[:name] == name }
            if matches.length > 1
              raise "Fly volume create \"#{name}\" has ambiguous matches; an explicit ID is required"
            end
            raise "Fly volume create \"#{name}\" remains unresolved" if matches.empty?

            matches.first
          end

          def assert_volume_provenance!(intent, vol, reason)
            return unless @opts[:automatic] && vol
            return if vol[:createdByAttemptId] == intent[:attemptId] && vol[:resolved] == true

            raise "Fly volume \"#{vol[:id] || vol[:name]}\" for attempt \"#{intent[:attemptId]}\" #{reason}; KEEP"
          end

          def delete_live_volume(vol_id)
            intent, vol, live_vol = load_live_volume_for_delete!(vol_id)
            return unless volume_deletable_now?(vol, live_vol)

            @provider.send(:delete_retired, intent, @generation, "/apps/#{intent[:appName]}/volumes/#{vol[:id]}",
                           @signal)
            @released_volumes.add(vol[:id])
          end

          def load_live_volume_for_delete!(vol_id)
            intent = fresh!
            vol = intent[:volumes].find { |c| c[:id] == vol_id }
            live = read_live(intent)
            live_vol = live[:volumes].find { |c| c[:id] == vol_id }
            check_sweep_volume_reference!(live, vol, live_vol)
            assert_volume_provenance!(intent, vol, 'lost accepted-POST provenance before deletion')
            [intent, vol, live_vol]
          end

          def volume_deletable_now?(vol, live_vol)
            vol&.dig(:id) && (@opts[:retire] || !vol[:workspace]) && !live_vol&.dig(:attached_machine_id)
          end

          def check_sweep_volume_reference!(live, vol, live_vol)
            return unless @opts[:failed_sweep] && vol&.dig(:id)
            return unless volume_referenced_by_machine?(live[:machines],
                                                        vol[:id]) || live_vol&.dig(:attached_machine_id)

            raise "Fly volume \"#{vol[:id]}\" gained a Machine reference during sweep; KEEP"
          end

          def volume_referenced_by_machine?(machines, vol_id)
            machines.any? { |m| Array(m.dig(:config, :mounts)).any? { |mt| mt[:volume] == vol_id } }
          end
        end

        # External Flycast address settlement phase for AttemptSettlement.
        module SettlementAddressPhase
          private

          def settle_addresses_phase?(intent, machine)
            live = read_live(intent)
            if !intent[:addresses].empty? &&
               (live[:machines].any? { |c| c[:id] != machine&.dig(:id) } || active_sibling?(intent))
              return false
            end

            intent[:addresses].each { |recorded| settle_one_address(recorded) }
            true
          end

          def settle_one_address(recorded)
            intent = fresh!
            address = find_address_intent(intent, recorded)
            return if address.nil? || (address[:resolved] && !address[:owned])

            _, address = resolve_address_intent(intent, address, recorded)
            release_owned_address(recorded) if address&.dig(:owned)
          end

          def find_address_intent(intent, recorded)
            intent[:addresses].find { |c| c[:targetApp] == recorded[:targetApp] && c[:network] == recorded[:network] }
          end

          def resolve_address_intent(intent, address, recorded)
            if @opts[:recorded_only] && (!address[:owned] || !address[:ip])
              raise "Fly address for attempt \"#{intent[:attemptId]}\" on \"#{address[:targetApp]}\" has no exact " \
                    'owned IP; refusing discovery during explicit retirement'
            end
            return [intent, address] if address[:resolved]

            ip = discover_address_ip!(intent, address)
            @journal.record_address(intent[:attemptId], address.merge(ip:, owned: true, resolved: true))
            updated = fresh!
            [updated, find_address_intent(updated, recorded)]
          end

          def discover_address_ip!(intent, address)
            assignments = @provider.send(:list_private_assignments, address[:targetApp], @signal)
            raise "Could not resolve Fly addresses on \"#{address[:targetApp]}\"" unless assignments

            match = assignments.find { |c| c[:network] == address[:network] }
            raise "Fly address allocation for attempt \"#{intent[:attemptId]}\" is unresolved" unless match&.dig(:ip)

            match[:ip]
          end

          def release_owned_address(recorded)
            intent = fresh!
            address = find_address_intent(intent, recorded)
            return unless address&.dig(:owned)
            raise "Owned Fly address for \"#{intent[:attemptId]}\" has no IP" unless address[:ip]

            encoded_ip = URI.encode_www_form_component(address[:ip])
            @provider.send(:delete_retired, intent, @generation,
                           "/apps/#{address[:targetApp]}/ip_assignments/#{encoded_ip}", @signal)
            @journal.record_address(intent[:attemptId], address.merge(owned: false, resolved: true))
          end
        end

        # App deletion and authoritative forgetting phase for AttemptSettlement.
        module SettlementAppPhase
          private

          def active_sibling?(intent)
            Support.check_aborted!(@signal)
            siblings = @journal.for_app(intent[:appName])
            Support.check_aborted!(@signal)
            siblings.any? { |c| sibling_blocks_cleanup?(intent, c) }
          end

          def sibling_blocks_cleanup?(intent, candidate)
            return false if candidate[:attemptId] == intent[:attemptId]
            return true if candidate[:state] == 'serving'

            candidate[:state] == 'creating' && !@opts[:expired_creating_ids]&.include?(candidate[:attemptId])
          end

          def finalize_app_and_forget?(intent)
            live = read_live(intent)
            check_sweep_postconditions!(intent, live)
            return false if unsettled_resources_remain?(intent, live)

            app_settled = maybe_delete_app(live)
            return false if app_settled == :keep || automatic_app_keep?(intent, app_settled) || !@opts[:forget]

            perform_authoritative_forget?(app_settled)
          end

          def check_sweep_postconditions!(intent, live)
            return unless @opts[:failed_sweep] && @provider.send(:app_per_project?)
            raise "Fly app \"#{intent[:appName]}\" gained a Machine during sweep; KEEP" unless live[:machines].empty?
            return unless @opts[:delete_app] && !live[:volumes].empty?

            raise "Fly app \"#{intent[:appName]}\" is not empty; failed-create sweep is KEEP"
          end

          def unsettled_resources_remain?(intent, live)
            unsettled_volumes_or_machine?(intent, live) ||
              intent[:addresses].any? { |a| !a[:resolved] || a[:owned] } ||
              (@opts[:may_delete_app] && !live[:appGone] && active_sibling?(intent))
          end

          def unsettled_volumes_or_machine?(intent, live)
            return true if owned_volumes_remain?(intent, live) || unsettled_volumes?(intent, live)

            listed = own_machine(live[:machines], intent)
            !listed.nil? && !@released_machines.include?(listed[:id])
          end

          def owned_volumes_remain?(intent, live)
            return false if live[:appGone]

            intent[:volumes].any? do |v|
              next false if v[:resolved] == true && !v[:id]

              v[:id] ? !@released_volumes.include?(v[:id]) : live[:volumes].any? { |c| c[:name] == v[:name] }
            end
          end

          def unsettled_volumes?(intent, live)
            !live[:appGone] && intent[:volumes].any? { |v| v[:resolved] != true }
          end

          def maybe_delete_app(live)
            return true if live[:appGone]
            return false unless @opts[:may_delete_app]

            intent = fresh!
            live = read_live(intent)
            assert_app_deletable!(intent, live)
            return :keep if app_still_non_empty?(live)

            @provider.send(:delete_retired, intent, @generation, "/apps/#{intent[:appName]}", @signal)
            true
          end

          def app_still_non_empty?(live)
            !live[:machines].empty? || ((@opts[:automatic] || !@opts[:retire]) && !live[:volumes].empty?)
          end

          def assert_app_deletable!(intent, live)
            if @opts[:failed_sweep] && (!live[:machines].empty? || !live[:volumes].empty?)
              raise "Fly app \"#{intent[:appName]}\" is not empty before app deletion; KEEP"
            end
            return unless @opts[:automatic]
            return if app_provenance_valid?(intent)

            raise "Fly app \"#{intent[:appName]}\" for attempt \"#{intent[:attemptId]}\" " \
                  'has no matching accepted-POST provenance; KEEP'
          end

          def app_provenance_valid?(intent)
            intent[:appCreatedByAttemptId] == intent[:attemptId] && intent[:appCreateResolved] == true
          end

          def automatic_app_keep?(intent, app_settled)
            @opts[:automatic] && @opts[:app_required] && !app_settled &&
              !@provider.send(:unresolved_machine_identity?, intent)
          end

          def perform_authoritative_forget?(app_settled)
            intent = fresh!
            @provider.send(:assert_authoritative_forget, intent, @signal,
                           { machineIds: @released_machines, volumeIds: @released_volumes },
                           { required: @opts[:app_required], settled: app_settled })
            @journal.forget(intent[:attemptId], @generation)
            true
          end
        end

        # Lock-fenced settlement of a single durable create attempt (machine, volumes, addresses, app, forget).
        class AttemptSettlement
          include SettlementMachinePhase
          include SettlementVolumePhase
          include SettlementAddressPhase
          include SettlementAppPhase

          def initialize(provider, snapshot, signal, generation, options = {})
            @provider = provider
            @snapshot = snapshot
            @signal = signal
            @generation = generation
            @opts = normalize_options(options)
            @journal = provider.send(:journal_adapter) ||
                       raise('A durable create-attempt journal is required for settlement')
            @released_machines = Set.new
            @released_volumes = Set.new
          end

          def settle?
            intent = fresh!
            live = read_live(intent)
            intent = adopt_observed_machine(intent, live)
            machine = locate_machine(intent, live)
            intent = record_discovered_machine(intent, machine)
            return false unless handle_machine_phase?(intent, machine)

            settle_volumes(fresh!)
            return false unless settle_addresses_phase?(fresh!, machine)

            finalize_app_and_forget?(fresh!)
          end

          private

          def normalize_options(options)
            automatic = options.fetch(:automatic, false)
            delete_app = options.fetch(:delete_app, true)
            app_required = delete_app && @provider.send(:app_per_project?)
            normalize_flags(options, automatic, delete_app, app_required).merge(normalize_scope(options))
          end

          def normalize_flags(options, automatic, delete_app, app_required)
            { automatic:, retire: options.fetch(:retire, false),
              failed_sweep: options.fetch(:failed_machine_sweep, false),
              delete_app:, forget: options.fetch(:forget, true),
              app_required:, may_delete_app: app_required && !automatic }
          end

          def normalize_scope(options)
            { observed_machines: Array(options[:observed_machines]),
              expired_creating_ids: options[:expired_creating_ids],
              recorded_only: options.fetch(:recorded_resources_only, false),
              expected_app: options[:expected_app_name], expected_machine: options[:expected_machine_id] }
          end

          def fresh!
            Support.check_aborted!(@signal)
            @journal.assert_generation(@snapshot[:attemptId], @generation)
            current = @journal.get(@snapshot[:attemptId])
            Support.check_aborted!(@signal)
            validate_fresh_attempt!(current)
            current
          end

          def validate_fresh_attempt!(current)
            if current.nil? || (current[:generation] || 1) != @generation
              raise "Fly create attempt \"#{@snapshot[:attemptId]}\" was superseded"
            end
            unless %w[failed abandoned].include?(current[:state])
              raise "Fly create attempt \"#{@snapshot[:attemptId]}\" is no longer settleable"
            end
            return unless scope_changed?(current)

            raise "Fly create attempt \"#{@snapshot[:attemptId]}\" changed outside the caller-validated scope"
          end

          def scope_changed?(current)
            (@opts[:expected_app] && current[:appName] != @opts[:expected_app]) ||
              (@opts[:expected_machine] && @provider.send(:recorded_machine_id, current) != @opts[:expected_machine])
          end

          def read_live(intent)
            @provider.send(:read_attempt_app_state, intent[:appName], @signal)
          end
        end

        # Reconciliation and locked-retirement orchestration mixed into Provider.
        module Reconciler
          def reconcile_create_attempts(options = {})
            journal = journal_adapter
            return { deleted: 0, failed: 0 } unless journal

            cutoff = reconcile_cutoff(options)
            intents = select_reclaimable_intents(journal, cutoff, options)
            expired_ids = intents.select { |i| i[:state] == 'creating' }.to_set { |i| i[:attemptId] }
            run_reconcile_loop(journal, intents, { cutoff:, expired_ids: })
          end

          private

          def reconcile_cutoff(options)
            now_ms = Support.fetch_opt(options, :now) || Support.now_ms(@now)
            timeout_ms = Support.fetch_opt(options, :createTimeoutMs, :create_timeout_ms) || (15 * 60_000)
            Time.at((now_ms - timeout_ms) / 1000.0).utc
          end

          def select_reclaimable_intents(journal, cutoff, options)
            filter_id = Support.fetch_opt(options, :attemptId, :attempt_id)
            journal.reclaimable(cutoff).select { |i| filter_id.nil? || i[:attemptId] == filter_id }
          end

          def run_reconcile_loop(journal, intents, state)
            summary = { deleted: 0, failed: 0 }
            intents.each { |intent| reconcile_single_intent(journal, intent, state, summary) }
            summary
          end

          def reconcile_single_intent(journal, intent, state, summary)
            raise 'Attempt settlement requires its lifecycle lock' unless journal.with_lock?

            forgotten = journal.with_lock(intent) do |signal, generation|
              reconcile_under_lock(journal, intent, state, signal, generation)
            end
            summary[:deleted] += 1 if forgotten
          rescue StandardError => e
            record_reconcile_failure(intent, e, summary)
          end

          def reconcile_under_lock(journal, intent, state, signal, generation)
            current = journal.get(intent[:attemptId])
            return false unless current && attempt_reclaimable_now?(journal, current, state[:cutoff])

            Support.check_aborted!(signal)
            failed_sweep = current[:machineCreateFailed] == true
            assert_failed_machine_sweepable(current, signal) if failed_sweep
            journal.retire(current[:attemptId], generation) if %w[failed creating].include?(current[:state])
            Support.check_aborted!(signal)
            execute_reconcile_settlement(current, signal, generation, failed_sweep, state[:expired_ids])
          end

          def attempt_reclaimable_now?(journal, current, cutoff)
            return false if current[:state] == 'serving'
            return true unless current[:state] == 'creating'

            journal.reclaimable(cutoff).any? { |c| c[:attemptId] == current[:attemptId] }
          end

          def execute_reconcile_settlement(current, signal, generation, failed_sweep, expired_ids)
            settled = settle_create_attempt?(current, signal, generation,
                                             automatic: true, retire: failed_sweep,
                                             failed_machine_sweep: failed_sweep, expired_creating_ids: expired_ids)
            if failed_sweep && !settled
              raise "Fly failed-create sweep for \"#{current[:attemptId]}\" remains incomplete"
            end

            settled
          end

          def record_reconcile_failure(intent, error, summary)
            return if error.message.include?('no longer settleable')

            summary[:failed] += 1
            Support.log(@logger, :warn, 'Could not reconcile a Fly create attempt; retaining its durable intent',
                        { attemptId: intent[:attemptId], app: intent[:appName], error: })
          end

          def settle_create_attempt?(snapshot, signal, generation, options = {})
            AttemptSettlement.new(self, snapshot, signal, generation, options).settle?
          end

          def retire_create_attempt(snapshot, outer_signal, options)
            journal = journal_adapter
            raise 'Attempt settlement requires its lifecycle lock' unless journal&.with_lock?

            journal.with_lock(snapshot) do |lock_signal, generation|
              signal = AbortSignal.any([outer_signal, lock_signal])
              retire_under_lock?(journal, snapshot, signal, generation, options)
            end
          end

          def retire_under_lock?(journal, snapshot, signal, generation, options)
            Support.check_aborted!(signal)
            current = journal.get(snapshot[:attemptId])
            Support.check_aborted!(signal)
            return false unless current

            assert_retire_scope!(snapshot, current, options)
            retire_if_needed!(journal, current, signal, generation)
            settle_create_attempt?(current, signal, generation, options.merge(retire: true))
          end

          def retire_if_needed!(journal, current, signal, generation)
            return if current[:state] == 'abandoned'

            Support.check_aborted!(signal)
            journal.retire(current[:attemptId], generation)
            Support.check_aborted!(signal)
          end

          def assert_retire_scope!(snapshot, current, options)
            bad_app = options[:expected_app_name] && current[:appName] != options[:expected_app_name]
            bad_m = options[:expected_machine_id] && recorded_machine_id(current) != options[:expected_machine_id]
            return unless bad_app || bad_m

            raise "Fly create attempt \"#{snapshot[:attemptId]}\" changed outside the caller-validated scope"
          end
        end
      end
    end
  end
end
