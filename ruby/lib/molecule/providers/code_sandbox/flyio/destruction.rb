# frozen_string_literal: true

require 'uri'
require_relative 'api'
require_relative 'flycast'
require_relative 'ids'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Legacy unjournaled per-project app destruction helpers.
        module LegacyAppDestruction
          private

          def destroy_legacy_app(app, machines, signal)
            routes = collect_legacy_routes(machines)
            machines.each do |machine|
              request_for_destruction("/apps/#{app}/machines/#{machine[:id]}?force=true",
                                      { method: 'DELETE', null_on: [404] }, signal)
            end
            release_legacy_app_routes(app, routes, signal)
            delete_empty_legacy_app!(app, signal)
          end

          def collect_legacy_routes(machines)
            route_key = :"#{@metadata_prefix}.#{Flycast::PRIVATE_ROUTES_METADATA_SUFFIX}"
            machines.each_with_object({}) do |machine, acc|
              acc.merge!(Flycast.decode_private_routes(machine.dig(:config, :metadata, route_key)))
            end
          end

          def release_legacy_app_routes(app, routes, signal)
            routes.each do |target_app, ip|
              unless private_route_matches_network?(target_app, ip, network_for(app), signal)
                Support.log(@logger, :warn, 'Kept a Fly private (Flycast) address with unvalidated network ownership',
                            { targetApp: target_app, ip:, app: })
                next
              end
              request_for_destruction("/apps/#{target_app}/ip_assignments/#{URI.encode_www_form_component(ip)}",
                                      { method: 'DELETE', null_on: [404] }, signal)
            end
          end

          def delete_empty_legacy_app!(app, signal)
            remaining = read_attempt_app_state(app, signal)
            raise "Refusing to delete Fly app \"#{app}\" while a Machine remains" unless remaining[:machines].empty?
            return if remaining[:appGone]

            request_for_destruction("/apps/#{app}", { method: 'DELETE', null_on: [404] }, signal)
          end
        end

        # Journaled two-pass per-project app destruction helpers.
        module AppDestruction
          include LegacyAppDestruction

          private

          def resolve_expected_app!(project_id, expected_app_name)
            app = Ids.app_name_for_project(app_prefix, project_id)
            if !expected_app_name.nil? && expected_app_name != app
              raise "Refusing to delete Fly app \"#{expected_app_name}\": its durable identity resolves to \"#{app}\""
            end

            app
          end

          def list_app_machines_for_destroy(app, signal)
            listed = request_for_destruction("/apps/#{app}/machines", { null_on: [404] }, signal)
            listed.is_a?(Array) ? listed : []
          end

          def destroy_journaled_app(app, project_id, machines, signal)
            journal = journal_adapter
            ctx = collect_durable_app_attempts(journal, app, project_id, machines, signal)
            raise "Refusing to retire Fly app \"#{app}\" without its lifecycle lock" unless journal.with_lock?

            run_two_pass_app_retirement(journal, ctx)
            assert_app_attempts_forgotten!(journal, ctx[:durable], app, signal)
          end

          def collect_durable_app_attempts(journal, app, project_id, machines, signal)
            ctx = { durable: {}, expected_ids: {}, machines:, app:, signal: }
            journal.for_app(app).each { |intent| ctx[:durable][intent[:attemptId]] = intent }
            Support.check_aborted!(signal)
            add_hinted_attempts!(journal, ctx)
            adopt_untracked_machines!(ctx[:durable], app, project_id, machines)
            seed_legacy_app_attempt!(ctx[:durable], app, project_id)
            ctx
          end

          def seed_legacy_app_attempt!(durable, app, project_id)
            return unless durable.empty?

            adopted = journal_legacy_app(app, project_id)
            durable[adopted[:attemptId]] = adopted
          end

          def add_hinted_attempts!(journal, ctx)
            meta_key = :"#{@metadata_prefix}.createAttempt"
            ctx[:machines].each do |machine|
              attempt_id = machine.dig(:config, :metadata, meta_key)
              register_hinted_attempt!(journal, ctx, machine[:id], attempt_id) if attempt_id
            end
          end

          def register_hinted_attempt!(journal, ctx, machine_id, attempt_id)
            intent = journal.get(attempt_id)
            Support.check_aborted!(ctx[:signal])
            return unless intent

            unless intent[:appName] == ctx[:app] && recorded_machine_id(intent) == machine_id
              raise "Refusing copied createAttempt metadata for Machine \"#{machine_id}\" in app \"#{ctx[:app]}\""
            end

            ctx[:durable][intent[:attemptId]] = intent
            ctx[:expected_ids][intent[:attemptId]] = machine_id
          end

          def adopt_untracked_machines!(durable, app, project_id, machines)
            meta_key = :"#{@metadata_prefix}.createAttempt"
            machines.each do |machine|
              next if machine_tracked_in?(durable, app, machine[:id], machine.dig(:config, :metadata, meta_key))

              adopted = journal_legacy_machine(app, machine, project_id)
              durable[adopted[:attemptId]] = adopted
            end
          end

          def machine_tracked_in?(durable, app, machine_id, attempt_id)
            durable.each_value.any? do |intent|
              intent[:appName] == app &&
                ((intent[:attemptId] == attempt_id && recorded_machine_id(intent) == machine_id) ||
                  intent[:sandboxId] == "#{app}:#{machine_id}")
            end
          end

          def run_two_pass_app_retirement(journal, ctx)
            [false, true].each do |delete_app|
              ctx[:durable].each_value { |snapshot| retire_app_attempt_pass(journal, snapshot, ctx, delete_app) }
            end
          end

          def retire_app_attempt_pass(journal, snapshot, ctx, delete_app)
            current = journal.get(snapshot[:attemptId])
            Support.check_aborted!(ctx[:signal])
            return unless current

            retire_create_attempt(current, ctx[:signal],
                                  delete_app:, forget: delete_app, observed_machines: ctx[:machines],
                                  expected_app_name: ctx[:app],
                                  expected_machine_id: ctx[:expected_ids][current[:attemptId]])
          end

          def assert_app_attempts_forgotten!(journal, durable, app, signal)
            retained = durable.keys.any? { |id| !journal.get(id).nil? }
            Support.check_aborted!(signal)
            raise "Fly app \"#{app}\" retirement has not fully settled" if retained
          end
        end

        # Unjournaled sandbox destruction helpers.
        module UnjournaledDestruction
          private

          def describe_destroy_failure(step, id, error)
            status = error.is_a?(FlyApiError) ? "HTTP #{error.status}" : 'no HTTP status'
            "Fly sandbox destroy failed at the #{step} for #{id} (#{status}): #{error.message}"
          end

          def destroy_unjournaled_sandbox(target, obs, signal)
            delete_machine_for_destroy!(target, signal)
            if app_per_project?
              destroy_unjournaled_per_project_app!(target, obs[:routes], signal)
            else
              destroy_unjournaled_shared_resources!(target[:app], obs[:volume_ids], obs[:routes], signal)
            end
            nil
          end

          def delete_machine_for_destroy!(target, signal)
            request_for_destruction("/apps/#{target[:app]}/machines/#{target[:machine_id]}?force=true",
                                    { method: 'DELETE', null_on: [404] }, signal)
          rescue StandardError => e
            Support.check_aborted!(signal)
            Support.log(@logger, :error, 'Failed to destroy Fly Machine', { id: target[:id], error: e })
            raise CausedError.new(describe_destroy_failure('machine delete', target[:id], e), cause: e)
          end

          def destroy_unjournaled_per_project_app!(target, routes, signal)
            app_error = attempt_delete_per_project_app(target[:app], signal)
            release_private_routes(routes, signal, network_for(target[:app]))
            return unless app_error

            raise CausedError.new(describe_destroy_failure('app delete', target[:id], app_error), cause: app_error)
          end

          def attempt_delete_per_project_app(app, signal)
            remaining = read_attempt_app_state(app, signal)
            raise "Refusing to delete Fly app \"#{app}\" while a Machine remains" unless remaining[:machines].empty?

            unless remaining[:appGone]
              request_for_destruction("/apps/#{app}", { method: 'DELETE', null_on: [404] }, signal)
            end
            nil
          rescue StandardError => e
            Support.log(@logger, :error, 'Failed to delete Fly sandbox app — its volumes and 6PN network may leak',
                        { app:, error: e })
            e
          end

          def destroy_unjournaled_shared_resources!(app, volume_ids, routes, signal)
            volume_ids.each { |vol_id| delete_shared_volume(app, vol_id, signal) }
            release_private_routes(routes, signal, network_for(app))
          end

          def delete_shared_volume(app, vol_id, signal)
            request_for_destruction("/apps/#{app}/volumes/#{vol_id}", { method: 'DELETE', null_on: [404] }, signal)
          rescue StandardError => e
            Support.check_aborted!(signal)
            Support.log(@logger, :warn, 'Failed to remove Fly volume', { app:, volumeId: vol_id, error: e })
          end
        end

        # Explicit sandbox, attempt, and per-project app destruction workflows mixed into Provider.
        module Destruction
          include AppDestruction
          include UnjournaledDestruction

          def destroy_app(project_id, expected_app_name = nil, sig = nil, signal: sig)
            raise 'Fly app destruction requires its lifecycle lock signal' unless signal
            raise 'Refusing to delete a shared Fly app as though a caller exclusively owned it' unless app_per_project?

            app = resolve_expected_app!(project_id, expected_app_name)
            machines = list_app_machines_for_destroy(app, signal)
            return destroy_journaled_app(app, project_id, machines, signal) if journal_adapter

            destroy_legacy_app(app, machines, signal)
          end

          def destroy_attempt(attempt_id, sig = nil, signal: sig)
            raise 'Fly attempt destruction requires its lifecycle lock signal' unless signal
            raise 'Use explicit per-project app destruction for a per-project Fly attempt' if app_per_project?

            journal = journal_adapter || raise('Fly attempt destruction requires its durable journal')
            snapshot = journal.get(attempt_id)
            Support.check_aborted!(signal)
            return nil unless snapshot

            forgotten = retire_create_attempt(snapshot, signal,
                                              delete_app: false, forget: true, recorded_resources_only: true)
            return nil if forgotten

            raise "Could not complete exact-resource cleanup for attempt \"#{attempt_id}\"; its intent was retained"
          end

          def destroy(id, sig = nil, signal: sig)
            raise 'Fly destruction requires its lifecycle lock signal' unless signal

            parsed = Ids.parse_sandbox_id(id)
            target = { id:, app: parsed[:app], machine_id: parsed[:machineId] }
            obs = observe_machine_before_destroy(target, signal)
            return destroy_journaled_sandbox(target, obs, signal) if journal_adapter

            destroy_unjournaled_sandbox(target, obs, signal)
          end

          private

          def observe_machine_before_destroy(target, signal)
            machine = request_for_destruction("/apps/#{target[:app]}/machines/#{target[:machine_id]}",
                                              { null_on: [404] }, signal)
            extract_machine_destroy_obs(machine)
          rescue StandardError => e
            Support.check_aborted!(signal)
            Support.log(@logger, :warn,
                        'Could not read the Fly Machine before destroy — its volumes and any private (Flycast) ' \
                        'addresses it recorded will not be cleaned up', { id: target[:id], error: e })
            { machine: nil, routes: {}, volume_ids: [], attempt_id: nil }
          end

          def extract_machine_destroy_obs(machine)
            meta = machine&.dig(:config, :metadata) || {}
            routes = Flycast.decode_private_routes(meta[:"#{@metadata_prefix}.#{Flycast::PRIVATE_ROUTES_METADATA_SUFFIX}"])
            vol_ids = app_per_project? ? [] : Array(machine&.dig(:config, :mounts)).filter_map { |m| m[:volume] }
            { machine:, routes:, volume_ids: vol_ids, attempt_id: meta[:"#{@metadata_prefix}.createAttempt"] }
          end

          def destroy_journaled_sandbox(target, obs, signal)
            journal = journal_adapter
            durable = journal.for_app(target[:app])
            Support.check_aborted!(signal)
            intent = match_or_adopt_sandbox_intent(durable, target, obs)
            retire_matched_sandbox_intent!(journal, intent, target, obs, signal)
          end

          def match_or_adopt_sandbox_intent(durable, target, obs)
            intent = find_matching_durable_intent(durable, target, obs[:attempt_id])
            intent ||= journal_legacy_machine(target[:app], obs[:machine]) if obs[:machine]
            return intent if intent

            raise_unmatched_destroy_intent!(target[:id], durable.length)
          end

          def find_matching_durable_intent(durable, target, attempt_id)
            durable.find { |c| c[:attemptId] == attempt_id && recorded_machine_id(c) == target[:machine_id] } ||
              durable.find { |c| c[:sandboxId] == target[:id] }
          end

          def raise_unmatched_destroy_intent!(id, count)
            unless count.zero?
              raise "Refusing to destroy \"#{id}\" without its durable ownership record; " \
                    "#{count} other attempt(s) remain"
            end

            raise "Refusing to destroy \"#{id}\" before its legacy ownership can be journaled"
          end

          def retire_matched_sandbox_intent!(journal, intent, target, obs, signal)
            current = load_validated_retire_intent!(journal, intent[:attemptId], target[:machine_id], signal)
            forgotten = retire_create_attempt(
              current, signal, delete_app: app_per_project?, forget: true,
                               observed_machines: obs[:machine] ? [obs[:machine]] : [],
                               expected_app_name: target[:app], expected_machine_id: target[:machine_id]
            )
            return if forgotten

            raise "Could not complete every cleanup step for \"#{target[:id]}\"; its intent was retained"
          end

          def load_validated_retire_intent!(journal, attempt_id, machine_id, signal)
            current = journal.get(attempt_id)
            Support.check_aborted!(signal)
            raise "Fly create attempt \"#{attempt_id}\" disappeared" unless current

            durable_id = recorded_machine_id(current)
            return current if durable_id == machine_id

            raise "Refusing to retire attempt \"#{current[:attemptId]}\": caller named Machine \"#{machine_id}\" " \
                  "but durable identity is \"#{durable_id || 'unresolved'}\""
          end
        end
      end
    end
  end
end
