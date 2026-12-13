# frozen_string_literal: true

require 'json'
require 'time'
require_relative 'ids'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Preview URL rendering and Machine-to-SandboxDescriptor projection.
        module MachineProjection
          private

          def render_preview_url(app, machine_id, port = nil)
            template = cfg(:previewUrlTemplate, :preview_url_template) || 'https://{app}.fly.dev'
            resolved_port = port || cfg(:previewPort, :preview_port) || ProviderConfig::DEFAULT_PREVIEW_PORT
            template.gsub('{app}', app.to_s)
                    .gsub('{machineId}', machine_id.to_s)
                    .gsub('{port}', resolved_port.to_s)
          end

          def machine_to_descriptor(app, machine)
            metadata = (machine.dig(:config, :metadata) || {}).transform_keys(&:to_s)
            { id: Ids.to_sandbox_id(app, machine[:id]), projectId: metadata["#{@metadata_prefix}.projectId"],
              status: Ids.map_machine_state(machine[:state] || 'created'), labels: metadata.dup,
              createdAt: machine[:created_at], startedAt: first_started_at(machine),
              templateRef: metadata["#{@metadata_prefix}.templateId"] || machine.dig(:config, :image),
              volumeName: metadata["#{@metadata_prefix}.volumeName"], ports: [] }
          end

          def first_started_at(machine)
            starts = Array(machine[:events]).filter_map do |event|
              event[:timestamp] if event[:type] == 'start' && event[:timestamp].is_a?(Numeric)
            end
            return nil if starts.empty?

            Time.at(starts.min / 1000.0).utc.iso8601(3)
          end
        end

        # Machine activation, idle-policy updates, and guest resource updates.
        module MachineUpdates
          include MachineProjection

          def activate(id, options)
            command = Array(Support.fetch_opt(options, :command))
            raise 'A sandbox activation needs a startup command' if command.empty?

            parsed = Ids.parse_sandbox_id(id)
            idle_action = Support.fetch_opt(options, :idleAction, :idle_action)
            status = apply_idle_action(parsed[:app], parsed[:machineId], idle_action, command)
            start_machine(parsed[:app], parsed[:machineId]) unless status == 'running'
          end

          private

          def apply_idle_action(app, machine_id, action, command = nil)
            machine = read_machine_for_update!(app, machine_id, 'idlePolicyUnreadable',
                                               'Cannot change the idle policy of Fly Machine {{machineId}}: ' \
                                               'its config could not be read, so the Machine is left exactly as it is.')
            return Ids.map_machine_state(machine[:state] || 'created') if idle_action_unchanged?(machine, action,
                                                                                                 command)

            post_machine_update(app, machine_id, machine, build_idle_updated_config(machine[:config], action, command))
          end

          def idle_action_unchanged?(machine, action, command)
            services = machine.dig(:config, :services)
            same_policy = services.nil? || services.empty? || services.all? { |s| (s[:autostop] || 'off') == action }
            same_command = command.nil? || JSON.generate(machine.dig(:config, :init, :exec)) == JSON.generate(command)
            same_policy && same_command
          end

          def build_idle_updated_config(orig, action, command)
            config = orig.dup
            config[:services] = orig[:services].map { |s| s.merge(autostop: action) } if orig[:services]
            if command
              init = (orig[:init] || {}).dup
              init[:exec] = command.dup
              init.delete(:entrypoint)
              init.delete(:cmd)
              config[:init] = init
            end
            config
          end

          def apply_resources(app, machine_id, resources)
            validate_supported_resource_updates!(resources)
            machine = read_machine_for_update!(app, machine_id, 'resourcesUnreadable',
                                               'Cannot change resources of Fly Machine {{machineId}}: ' \
                                               'its config could not be read.')
            new_guest = merge_guest_resources(machine.dig(:config, :guest) || {}, resources)
            return Ids.map_machine_state(machine[:state] || 'created') if new_guest == (machine.dig(:config,
                                                                                                    :guest) || {})

            post_machine_update(app, machine_id, machine, machine[:config].merge(guest: new_guest))
          end

          def validate_supported_resource_updates!(resources)
            if Support.fetch_opt(resources, :diskMB, :disk_mb)
              raise 'Cannot change diskMB in place on Fly Machines: volume size is immutable via Machine update.'
            end
            return unless Support.fetch_opt(resources, :pidsLimit, :pids_limit)

            raise 'Cannot change pidsLimit in place on Fly Machines: ' \
                  'process limits are not supported by Fly guest config.'
          end

          def merge_guest_resources(current, resources)
            guest = current.dup
            cpu = Support.fetch_opt(resources, :cpu)
            cpu_kind = Support.fetch_opt(resources, :cpuKind, :cpu_kind)
            memory_mb = Support.fetch_opt(resources, :memoryMB, :memory_mb)
            guest[:cpus] = cpu unless cpu.nil?
            guest[:cpu_kind] = cpu_kind unless cpu_kind.nil?
            guest[:memory_mb] = memory_mb unless memory_mb.nil?
            guest
          end

          def read_machine_for_update!(app, machine_id, key, default_msg)
            machine = @client.request("/apps/#{app}/machines/#{machine_id}", null_on: [404])
            return machine if machine&.dig(:config)

            raise Support.translate("codeSandbox.flyio.error.#{key}", { machineId: machine_id }, default: default_msg)
          end

          def post_machine_update(app, machine_id, machine, config)
            was_running = %w[started starting].include?(machine[:state])
            body = { config: }
            body[:name] = machine[:name] if machine[:name]
            body[:region] = machine[:region] if machine[:region]
            body[:skip_launch] = true unless was_running
            @client.request("/apps/#{app}/machines/#{machine_id}", method: 'POST', body:)
            wait_for_started(app, machine_id) if was_running
            was_running ? 'running' : Ids.map_machine_state(machine[:state] || 'created')
          end
        end
      end
    end
  end
end
