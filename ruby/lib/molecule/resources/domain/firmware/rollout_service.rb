# frozen_string_literal: true

require_relative 'service'
require_relative '../../../logger'

module Molecule
  module Resources
    module Domain
      module Firmware
        # OTA rollout targeting, task materialization, device status reporting, and realtime broadcast.
        module RolloutService
          module_function

          def create_rollout_for_owner(user_id, raw_input)
            input = Support.normalize_hash(raw_input)
            return { 'ok' => false, 'reason' => 'not_found' } unless Service.uuid?(input['firmware_id'])

            fw_id = input['firmware_id'].downcase
            fleet_id = resolve_fleet_id(input['fleet_id'])
            selected = execute_rollout_tx(user_id, fw_id, fleet_id, input)
            return selected unless selected['ok']

            RolloutEvents.broadcast_rollout(selected)
            { 'ok' => true, 'rollout' => selected['rollout'], 'targets' => selected['targets'] }
          end

          def list_rollouts_for_owner(user_id, filters = {})
            options = Support.normalize_hash(filters)
            firmware = options['firmware_id']
            return [] if firmware && !Service.uuid?(firmware)

            list_rollouts(user_id, options, firmware&.downcase)
          end

          def list_rollouts(user_id, options, firmware_id)
            where = [{ field: 'owner_id', operator: '=', value: user_id }]
            where << { field: 'firmware_id', operator: '=', value: firmware_id } if firmware_id
            where << { field: 'status', operator: '=', value: options['status'] } if options['status']
            limit, page = options.values_at('limit', 'page')
            limit ||= 50
            rows = Database.find_many(ROLLOUT_TABLE, where:, orderBy: [{ field: 'created_at', direction: 'desc' }],
                                                     limit:, offset: ((page || 1) - 1) * limit)
            rows.map { |r| Service.rollout_record(r) }
          end

          def record_rollout_device_status(raw_opts)
            DeviceStatus.record(raw_opts)
          end

          def resolve_fleet_id(raw)
            return nil unless raw.is_a?(String) && !raw.empty?
            return raw.downcase if Service.uuid?(raw) || !Database.pool?

            nil
          end

          def execute_rollout_tx(user_id, fw_id, fleet_id, input)
            Service.with_firmware_lock(FW_TABLE, fw_id, user_id) do
              firmware = Service.get_firmware_for_owner(user_id, fw_id)
              next { 'ok' => false, 'reason' => 'not_found' } unless firmware
              next { 'ok' => false, 'reason' => 'not_published' } unless firmware['status'] == 'published'

              targets = resolve_targets(user_id, fleet_id, input['device_ids'])
              next { 'ok' => false, 'reason' => 'no_targets' } if targets.empty?

              materialize_rollout(user_id, firmware, fleet_id, targets, input['strategy'] || 'immediate')
            end
          end

          def resolve_targets(user_id, fleet_id, explicit_ids)
            owned = owner_device_ids(user_id).to_set
            fleet = fleet_id ? fleet_device_ids(user_id, fleet_id) : []
            candidates = Array(explicit_ids).map(&:downcase) + fleet
            candidates.select { |id| owned.include?(id) }.uniq
          end

          def owner_device_ids(user_id)
            Database.find_many(DEVICE_TABLE, where: [{ field: 'owner_id', operator: '=', value: user_id }],
                                             limit: 10_000).map { |r| r['id'] }
          end

          def fleet_device_ids(user_id, fleet_id)
            fleet = Database.find_by_id('fleets', fleet_id)
            return [] unless fleet && fleet['owner_id'] == user_id

            Database.find_many('fleet_memberships', where: [{ field: 'fleet_id', operator: '=', value: fleet_id }],
                                                    limit: 10_000).map { |m| m['device_id'] }
          end

          def materialize_rollout(user_id, firmware, fleet_id, targets, strategy)
            now = Support.iso_now
            attrs = rollout_attrs(user_id, firmware['id'], fleet_id, targets, strategy)
            row = Database.create(ROLLOUT_TABLE, attrs.merge(created_at: now, updated_at: now))[:data]
            raise 'Firmware rollout was not created' unless row

            rollout = Service.rollout_record(row)
            queued = targets.map { |dev_id| create_task_and_command(rollout['id'], firmware, dev_id, now) }
            { 'ok' => true, 'firmware' => firmware, 'rollout' => rollout, 'targets' => targets, 'queued' => queued }
          end

          def rollout_attrs(user_id, firmware_id, fleet_id, targets, strategy)
            {
              owner_id: user_id, firmware_id:, fleet_id:, device_ids: JSON.generate(targets),
              strategy:, status: 'active', target_count: targets.length, completed_count: 0,
              failed_count: 0, progress_percent: 0
            }
          end

          def create_task_and_command(rollout_id, firmware, device_id, now)
            task = Database.create(TASK_TABLE, { rollout_id:, firmware_id: firmware['id'], device_id:,
                                                 status: 'pending', error_message: nil, completed_at: nil,
                                                 created_at: now, updated_at: now })[:data]
            raise 'Firmware task was not created' unless task

            cmd = Database.create(COMMAND_TABLE, command_attrs(rollout_id, firmware, device_id, now))[:data]
            raise 'Firmware command was not created' unless cmd

            { 'deviceId' => device_id, 'command' => cmd }
          end

          def command_attrs(rollout_id, firmware, device_id, now)
            payload = JSON.generate({
                                      firmware_id: firmware['id'], version: firmware['version'],
                                      download_url: firmware['download_url'], checksum: firmware['checksum'],
                                      rollout_id:
                                    })
            { device_id:, command_type: 'firmware_update', payload:, priority: 'high', status: 'pending',
              result: nil, error_message: nil, acknowledged_at: nil, completed_at: nil,
              created_at: now, updated_at: now }
          end
        end

        # Best-effort notification of persisted rollout tasks.
        module RolloutEvents
          module_function

          def broadcast_rollout(selected)
            realtime = Bond.get(:realtime)
            return unless realtime.respond_to?(:broadcast)

            selected['queued'].each { |item| send_realtime(realtime, item, selected) }
          end

          def send_realtime(realtime, item, selected)
            dev_id = item['deviceId']
            realtime.broadcast("firmware:#{dev_id}", 'rollout',
                               { firmware: selected['firmware'], rollout_id: selected['rollout']['id'] })
            realtime.broadcast("commands:#{dev_id}", 'command', { command: item['command'] })
          rescue StandardError => e
            Logger.debug('Firmware rollout realtime delivery failed', { error: e })
            nil
          end
        end

        # Device task updates and rollout progress recalculation.
        module DeviceStatus
          module_function

          def record(raw_opts)
            opts = Support.normalize_hash(raw_opts)
            missing = { 'ok' => false, 'reason' => 'task_not_found' }
            return missing unless Service.uuid?(opts['rolloutId']) && Service.uuid?(opts['deviceId'])

            rollout_id = opts['rolloutId'].downcase
            device_id = opts['deviceId'].downcase
            Service.with_firmware_lock(ROLLOUT_TABLE, rollout_id, opts['ownerId']) do
              apply_device_status(rollout_id, device_id, opts, missing)
            end
          end

          def apply_device_status(rollout_id, device_id, opts, missing)
            rollout = Database.find_by_id(ROLLOUT_TABLE, rollout_id)
            return missing unless rollout && rollout['owner_id'] == opts['ownerId']

            device = Database.find_by_id(DEVICE_TABLE, device_id)
            return missing unless device && device['owner_id'] == opts['ownerId']

            task = find_task(rollout_id, device_id)
            return missing unless task

            update_task_and_rollout(task, rollout, device_id, opts)
            { 'ok' => true }
          end

          def find_task(rollout_id, device_id)
            Database.find_many(TASK_TABLE, where: [{ field: 'rollout_id', operator: '=', value: rollout_id },
                                                   { field: 'device_id', operator: '=',
                                                     value: device_id }], limit: 1).first
          end

          def update_task_and_rollout(task, rollout, device_id, opts)
            now = Support.iso_now
            finished = %w[completed failed].include?(opts['status'])
            Database.update_by_id(TASK_TABLE, task['id'], {
                                    status: opts['status'], error_message: opts['errorMessage'],
                                    completed_at: finished ? (task['completed_at'] || now) : nil, updated_at: now
                                  })
            recompute_rollout_progress(rollout, now)
            bump_device_version(opts['ownerId'], task['firmware_id'], device_id, now) if opts['status'] == 'completed'
          end

          def recompute_rollout_progress(rollout, now)
            id = rollout['id']
            completed = count_tasks(id, 'completed')
            failed = count_tasks(id, 'failed')
            target = rollout['target_count'].to_i
            done = completed + failed
            status = next_rollout_status(rollout['status'], done, target, failed)
            progress = target.positive? ? [100, ((done * 100.0) / target).round].min : 100
            updates = { completed_count: completed, failed_count: failed, progress_percent: progress,
                        status:, updated_at: now }
            Database.update_by_id(ROLLOUT_TABLE, id, updates)
          end

          def count_tasks(id, status)
            Database.count(TASK_TABLE, [{ field: 'rollout_id', operator: '=', value: id },
                                        { field: 'status', operator: '=', value: status }])
          end

          def next_rollout_status(current, done, target, failed)
            return 'canceled' if current == 'canceled'
            return 'active' if done < target

            failed.positive? ? 'failed' : 'completed'
          end

          def bump_device_version(owner_id, firmware_id, device_id, now)
            fw = Service.get_firmware_for_owner(owner_id, firmware_id)
            return unless fw

            Database.update_many(DEVICE_TABLE, [{ field: 'id', operator: '=', value: device_id },
                                                { field: 'owner_id', operator: '=', value: owner_id }],
                                 { firmware_version: fw['version'], updated_at: now })
          end
        end
      end
    end
  end
end
