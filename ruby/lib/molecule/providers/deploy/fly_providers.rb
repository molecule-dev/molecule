# frozen_string_literal: true

require 'timeout'
require_relative 'fly'

module Molecule
  module Providers
    module Deploy
      # In-place Fly Machines provider for the deploy-rollout state machine.
      class FlyInPlaceProvider
        attr_reader :name

        def initialize(options)
          Fly.require_app_name!(options.fetch(:app))
          @options = options
          @app = options.fetch(:app)
          @run = options[:run] || Fly.flyctl_runner
          @name = "fly:#{@app}"
        end

        def list = Fly.list_fly_machines(app: @app, run: @run)
        def serving?(machine) = @options.fetch(:isServing).call(machine[:id])

        def replace(machine)
          return @options[:replace].call(machine[:id]) if @options[:replace]

          opts = { app: @app, run: @run, restartBudgetMs: @options[:restartBudgetMs], pollMs: @options[:pollMs] }
          return if Fly.restart_fly_machine(opts, machine[:id])

          raise "machine #{machine[:id]} did not reach started after a restart"
        end

        def restore(machine)
          raise 'Fly in-place rollout has no restore path — pass options.restore' unless @options[:restore]

          @options[:restore].call(machine[:id])
        end
      end

      # Grow-then-shrink Fly Machines provider for the deploy-rollout state machine.
      class FlyInstanceProvider
        attr_reader :name

        def initialize(options)
          Fly.require_app_name!(options.fetch(:app))
          @options = options
          @app = options.fetch(:app)
          @run = options[:run] || Fly.flyctl_runner
          @name = "fly:#{@app}"
        end

        def list = Fly.list_fly_machines(app: @app, run: @run)

        def create(index)
          machine = @options.fetch(:launch).call(index)
          Fly.require_machine_id!(machine[:id])
          machine
        end

        def wait_ready(machine, timeout_ms = nil)
          return @options.fetch(:isServing).call(machine) unless timeout_ms&.positive?

          Timeout.timeout(timeout_ms / 1000.0) { @options.fetch(:isServing).call(machine) }
        rescue Timeout::Error
          false
        end

        def serving?(machine) = @options.fetch(:isServing).call(machine)
        def join(machine) = @options[:join]&.call(machine)
        def leave(machine) = @options[:leave]&.call(machine)

        def drain(machine, drain_ms)
          budget = [drain_ms, @options[:stopBudgetMs] || 60_000].min
          return if budget <= 0

          Fly.require_machine_id!(machine[:id])
          Fly.machine_command(@run, ['machine', 'stop', machine[:id], '--app', @app])
          poll_stopped(machine[:id], budget / 1000.0)
        end

        def destroy(machine)
          Fly.require_machine_id!(machine[:id])
          Fly.machine_command(@run, ['machine', 'destroy', machine[:id], '--app', @app, '--force'])
          nil
        end

        private

        def poll_stopped(machine_id, budget_s)
          deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + budget_s
          loop do
            state = list.find { |c| c[:id] == machine_id }&.dig(:state)
            return if state.nil? || %w[stopped destroyed].include?(state)

            remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
            return if remaining <= 0

            sleep([2.0, remaining].min)
          end
        end
      end
    end
  end
end
