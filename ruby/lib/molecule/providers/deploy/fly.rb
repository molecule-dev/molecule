# frozen_string_literal: true

require 'json'
require 'open3'

module Molecule
  module Providers
    module Deploy
      # Fly Machine listing parsing and homogeneity assertions.
      module FlyParser
        DURATION_RE = /\A(?:[0-9]+(?:ms|s|m|h))+\z/
        DURATION_UNIT = /(\d+)(ms|s|m|h)/
        UNIT_SCALE = { 'ms' => 1, 's' => 1000, 'm' => 60_000, 'h' => 3_600_000 }.freeze
        MACHINE_ID_RE = /\A[0-9a-f]{14}\z/

        module_function

        def parse_fly_duration_ms(value)
          return 0 unless value.is_a?(String) && value == value.strip && DURATION_RE.match?(value)

          value.scan(DURATION_UNIT).sum { |num, unit| num.to_i * UNIT_SCALE.fetch(unit, 0) }
        end

        def service_check_grace_ms(machine)
          services = machine.is_a?(Hash) ? machine.dig(:config, :services) : nil
          return 0 unless services.is_a?(Array)

          extract_checks(services).map { |c| c.is_a?(Hash) ? parse_fly_duration_ms(c[:grace_period]) : 0 }.max || 0
        end

        def extract_checks(services)
          services.flat_map { |s| s.is_a?(Hash) && s[:checks].is_a?(Array) ? s[:checks] : [] }
        end

        def read_image_ref(image)
          return image.empty? ? nil : image if image.is_a?(String)
          return nil unless image.is_a?(Hash)

          read_image_hash(image)
        end

        def read_image_hash(image)
          registry = non_empty_string(image[:registry])
          repository = non_empty_string(image[:repository])
          return nil unless registry && repository

          digest = non_empty_string(image[:digest])
          return "#{registry}/#{repository}@#{digest}" if digest

          tag = non_empty_string(image[:tag])
          tag ? "#{registry}/#{repository}:#{tag}" : nil
        end

        def non_empty_string(value) = value.is_a?(String) && !value.empty? ? value : nil

        def parse_fly_machine_list(json)
          parsed = JSON.parse(json, symbolize_names: true)
          raise 'flyctl machine list did not return an array' unless parsed.is_a?(Array)

          parsed.map { |machine| map_machine(machine) }
        rescue JSON::ParserError
          raise 'could not parse the flyctl Machine list'
        end

        def map_machine(machine)
          version = non_empty_string(machine[:instance_id]) || non_empty_string(machine[:version])
          { id: string_or_empty(machine[:id]), state: string_or_empty(machine[:state]),
            imageRef: machine_image_ref(machine), version:, gracePeriodMs: service_check_grace_ms(machine) }
        end

        def machine_image_ref(machine)
          cfg = machine.is_a?(Hash) ? machine[:config] : nil
          read_image_ref(cfg.is_a?(Hash) ? cfg[:image] : nil) || read_image_ref(machine[:image_ref])
        end

        def string_or_empty(value) = value.is_a?(String) ? value : ''

        def assert_homogeneous_fly_machines(machines, app_name: nil)
          app = app_name || 'the app'
          raise "#{app} has no Machines" if machines.empty?

          check_all_started!(machines, app)
          check_machine_fields!(machines, app)
          check_single_image!(machines, app)
        end

        def require_machine_id!(id)
          return if id.is_a?(String) && id.length == 14 && MACHINE_ID_RE.match?(id)

          raise 'unexpected machine id from flyctl'
        end

        def check_all_started!(machines, app)
          stopped = machines.reject { |m| m[:state] == 'started' }
          return if stopped.empty?

          desc = stopped.map { |m| "#{m[:id]} (#{m[:state]})" }.join(', ')
          raise "#{app} machine(s) #{desc} are not started — start them before rolling so every Machine gets the change"
        end

        def check_machine_fields!(machines, app)
          seen = Set.new
          machines.each do |m|
            require_machine_id!(m[:id])
            raise "Duplicate machine #{m[:id]} in #{app}" if seen.include?(m[:id])

            seen.add(m[:id])
            check_image_and_version!(m)
          end
        end

        def check_image_and_version!(machine)
          unless machine[:imageRef]
            raise "machine #{machine[:id]} has no readable image ref — a change that cannot name its image " \
                  'would outlive it'
          end

          return if machine[:version]

          raise "machine #{machine[:id]} has no configuration version (instance_id/version) — a change " \
                'bound only to the image ref survives a same-tag redeploy'
        end

        def check_single_image!(machines, app)
          refs = machines.map { |m| m[:imageRef] }.uniq
          if refs.length > 1
            raise "#{app} Machines are running MIXED builds (images: #{refs.join(', ')}) — a deploy is in " \
                  'flight or a Machine was started separately. Wait for it to settle, then re-run.'
          end

          { ids: machines.map { |m| m[:id] }, imageRef: refs.first,
            machineVersions: machines.to_h { |m| [m[:id], m[:version]] } }
        end
      end

      # Fly Machines CLI execution helpers.
      module Fly
        include FlyParser

        APP_NAME_RE = /\A[a-z0-9][a-z0-9-]{0,62}\z/

        module_function

        def flyctl_runner(cwd: nil)
          lambda do |args|
            opts = cwd ? { chdir: cwd } : {}
            stdout, stderr, status = Open3.capture3('flyctl', *args, **opts)
            { status: status.exitstatus, stdout:, stderr: }
          rescue Errno::ENOENT => e
            { status: nil, stdout: '', stderr: e.message }
          end
        end

        def require_app_name!(app)
          return if app.is_a?(String) && app == app.strip && APP_NAME_RE.match?(app)

          raise 'A valid Fly app name is required'
        end

        def require_machine_id!(id) = FlyParser.require_machine_id!(id)

        def machine_command(run, args)
          res = run.call(args)
          unless res[:status]&.zero?
            raise "flyctl #{args[0]} #{args[1]} failed (exit #{res[:status].nil? ? 'unknown' : res[:status]})"
          end

          res[:stdout]
        end

        def list_fly_machines(app:, run: nil)
          require_app_name!(app)
          runner = run || flyctl_runner
          FlyParser.parse_fly_machine_list(machine_command(runner, ['machine', 'list', '--app', app, '--json']))
        end

        def restart_fly_machine?(options, machine_id)
          app = options.fetch(:app)
          require_app_name!(app)
          require_machine_id!(machine_id)
          runner = options[:run] || flyctl_runner
          machine_command(runner, ['machine', 'restart', machine_id, '--app', app])
          wait_machine_started?(app, runner, machine_id, options)
        end
        alias restart_fly_machine restart_fly_machine?
        module_function :restart_fly_machine

        def wait_machine_started?(app, runner, machine_id, options)
          budget = [0, options[:restartBudgetMs] || 360_000].max / 1000.0
          deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + budget
          poll_s = [1, options[:pollMs] || 5000].max / 1000.0
          started = false
          loop do
            state = machine_state(app, runner, machine_id)
            return true if state == 'started'

            started = ensure_machine_started?(app, runner, machine_id, state, started)
            return false unless sleep_remaining?(deadline, poll_s)
          end
        end

        def machine_state(app, runner, machine_id)
          list_fly_machines(app:, run: runner).find { |m| m[:id] == machine_id }&.dig(:state)
        end

        def sleep_remaining?(deadline, poll_s)
          remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
          return false if remaining <= 0

          sleep([poll_s, remaining].min)
          true
        end

        def ensure_machine_started?(app, runner, machine_id, state, started)
          return started if started || !%w[stopped suspended].include?(state)

          machine_command(runner, ['machine', 'start', machine_id, '--app', app])
          true
        end
      end
    end
  end
end
