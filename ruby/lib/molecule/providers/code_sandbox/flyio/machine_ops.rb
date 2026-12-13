# frozen_string_literal: true

require_relative 'api'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Machine start and multi-round wait-for-started polling helpers.
        module MachineStartWait
          MAX_WAIT_SECONDS = 60
          DEFAULT_START_TIMEOUT_SECONDS = 180

          private

          def start_machine(app, machine_id)
            begin
              @client.request("/apps/#{app}/machines/#{machine_id}/start", method: 'POST')
            rescue StandardError => e
              return if running_or_starting?(app, machine_id, e)
            end
            wait_for_started(app, machine_id)
          end

          def running_or_starting?(app, machine_id, error)
            machine = safe_read_machine(app, machine_id)
            if machine&.dig(:state) == 'started'
              log_already_running(app, machine_id, machine[:state])
              return true
            end
            raise error unless machine&.dig(:state) == 'starting'

            Support.log(@logger, :debug,
                        'Fly Machine start rejected but the Machine is already starting — waiting for started',
                        { app:, machineId: machine_id })
            false
          end

          def log_already_running(app, machine_id, state)
            Support.log(@logger, :debug, 'Fly Machine start rejected but the Machine is already running',
                        { app:, machineId: machine_id, state: })
            nil
          end

          def safe_read_machine(app, machine_id, signal = nil)
            @client.request("/apps/#{app}/machines/#{machine_id}", null_on: [404], signal:)
          rescue StandardError
            nil
          end

          def wait_for_started(app, machine_id, owner = nil)
            total_secs = [cfg(:startTimeoutSeconds, :start_timeout_seconds) || DEFAULT_START_TIMEOUT_SECONDS, 1].max
            deadline = Support.now_ms(@now) + (total_secs * 1000)
            last_state, last_error = poll_wait_rounds(app, machine_id, owner, deadline)
            return if last_state == :started

            raise_start_timeout!(app, machine_id, total_secs, last_state, last_error)
          end

          def poll_wait_rounds(app, machine_id, owner, deadline)
            last_state = last_error = nil
            loop do
              return [:started, nil] if checked_wait_round?(app, machine_id, owner, deadline)
            rescue StandardError => e
              last_state, last_error = handle_wait_round_error(app, machine_id, owner, e)
              return [:started, nil] if last_state == :started
              break unless continue_waiting_for_start?(last_state, deadline)

              @client.sleep(1000)
            end
            [last_state, last_error]
          end

          def checked_wait_round?(app, machine_id, owner, deadline)
            check_owner_fence!(owner)
            single_wait_round?(app, machine_id, owner, deadline)
          end

          def continue_waiting_for_start?(last_state, deadline)
            %w[created starting].include?(last_state) && Support.now_ms(@now) < deadline
          end

          def handle_wait_round_error(app, machine_id, owner, error)
            Support.check_aborted!(owner[:signal]) if owner
            [recheck_state_after_wait_error(app, machine_id, owner), error]
          end

          def single_wait_round?(app, machine_id, owner, deadline)
            remaining = ((deadline - Support.now_ms(@now)).to_f / 1000.0).ceil
            seconds = remaining.clamp(1, MAX_WAIT_SECONDS)
            @client.request("/apps/#{app}/machines/#{machine_id}/wait?state=started&timeout=#{seconds}",
                            attempts: 1, timeout_ms: (seconds + 15) * 1000, signal: owner&.dig(:signal))
            check_owner_fence!(owner)
            true
          end

          def recheck_state_after_wait_error(app, machine_id, owner)
            machine = safe_read_machine(app, machine_id, owner&.dig(:signal))
            if machine&.dig(:state) == 'started'
              check_owner_fence!(owner)
              return :started
            end
            machine&.dig(:state)
          end

          def check_owner_fence!(owner)
            return unless owner

            journal_adapter&.assert_generation(owner[:attemptId], owner[:generation])
            Support.check_aborted!(owner[:signal])
          end

          def raise_start_timeout!(app, machine_id, total_secs, last_state, last_error)
            raise CausedError.new(
              Support.translate(
                'codeSandbox.flyio.error.startTimeout',
                { app:, machineId: machine_id, seconds: total_secs.to_s, state: last_state || 'unknown' },
                default: 'Fly Machine {{machineId}} in app "{{app}}" did not reach "started" within ' \
                         '{{seconds}}s (last observed state: {{state}}).'
              ), cause: last_error
            )
          end
        end

        # Exec precondition retry and Machine state-annotation helpers.
        module MachineOps
          include MachineStartWait

          EXEC_BODY_DROPPED_CONNECTION = /exec request failed/i
          EXEC_BODY_MACHINE_NOT_RUNNING = /machine not running/i
          EXEC_PRECONDITION_ATTEMPTS = 4
          EXEC_PRECONDITION_BACKOFF_MS = [1000, 3000, 7000].freeze
          EXEC_PRECONDITION_BUDGET_MS = 60_000
          WARMING_STATES = %w[started starting replacing].freeze

          def self.transient_exec_precondition?(error, machine_state = nil)
            return false unless error.is_a?(FlyApiError) && error.status == 412
            return true if EXEC_BODY_DROPPED_CONNECTION.match?(error.body)

            EXEC_BODY_MACHINE_NOT_RUNNING.match?(error.body) && machine_warming_up?(machine_state)
          end

          def self.machine_warming_up?(state)
            WARMING_STATES.include?(state.to_s)
          end

          def self.exec_precondition_backoff_ms(attempt)
            EXEC_PRECONDITION_BACKOFF_MS[(attempt - 1).clamp(0, EXEC_PRECONDITION_BACKOFF_MS.length - 1)]
          end

          private

          def read_machine_state(app, machine_id)
            machine = @client.request("/apps/#{app}/machines/#{machine_id}", null_on: [404])
            machine&.dig(:state)
          rescue StandardError => e
            Support.log(@logger, :debug, 'Could not read the Machine state while an exec was refused',
                        { app:, machineId: machine_id, error: e })
            nil
          end

          def raw_exec(app, machine_id, owner = nil)
            lambda do |command, timeout_seconds|
              execute_raw_exec_with_retries(app, machine_id, owner, command, timeout_seconds)
            end
          end

          def execute_raw_exec_with_retries(app, machine_id, owner, command, timeout_seconds)
            deadline = Support.now_ms(@now) + EXEC_PRECONDITION_BUDGET_MS
            attempt = 1
            loop do
              return dispatch_raw_exec(app, machine_id, owner, command, timeout_seconds)
            rescue StandardError => e
              handle_exec_precondition_error!(app, machine_id, e, attempt, deadline)
              attempt += 1
            end
          end

          def dispatch_raw_exec(app, machine_id, owner, command, timeout_seconds)
            path = "/apps/#{app}/machines/#{machine_id}/exec"
            req = { method: 'POST', body: { command:, timeout: timeout_seconds },
                    timeout_ms: (timeout_seconds + 15) * 1000, retry_statuses: [404] }
            res = owner ? request_for_attempt(owner, path, req) : @client.request(path, **req)
            res || {}
          end

          def handle_exec_precondition_error!(app, machine_id, error, attempt, deadline)
            state = error.is_a?(FlyApiError) && error.status == 412 ? read_machine_state(app, machine_id) : nil
            unless MachineOps.transient_exec_precondition?(error, state)
              raise with_machine_state(error, app, machine_id, state)
            end

            if attempt >= EXEC_PRECONDITION_ATTEMPTS || Support.now_ms(@now) >= deadline
              Support.log(@logger, :warn, 'Fly kept refusing the exec with a transient precondition',
                          { app:, machineId: machine_id, attempt:, state: state || 'unreadable' })
              raise with_machine_state(error, app, machine_id, state)
            end

            retry_transient_exec(app, machine_id, attempt, state)
          end

          def retry_transient_exec(app, machine_id, attempt, state)
            Support.log(@logger, :warn, 'Fly refused the exec with a transient precondition; retrying',
                        { app:, machineId: machine_id, attempt:, attempts: EXEC_PRECONDITION_ATTEMPTS,
                          state: state || 'unreadable' })
            wait_for_exec_ready(app, machine_id, state)
            @client.sleep(MachineOps.exec_precondition_backoff_ms(attempt))
          end

          def wait_for_exec_ready(app, machine_id, state = :unset)
            machine_state = state == :unset ? read_machine_state(app, machine_id) : state
            return if machine_state == 'started'

            wait_for_started(app, machine_id)
          rescue StandardError => e
            Support.log(@logger, :warn, 'The Machine did not report started after a refused exec; retrying the exec',
                        { app:, machineId: machine_id, state: machine_state || 'unknown', error: e })
          end

          def with_machine_state(error, app, machine_id, known_state = :unset)
            return StandardError.new(error.to_s) unless error.is_a?(StandardError)
            return error unless error.is_a?(FlyApiError) && error.status == 412
            return error if /machine state:/i.match?(error.message)

            read = known_state == :unset ? read_machine_state(app, machine_id) : known_state
            FlyApiError.new(error.method, error.path, error.status,
                            "#{error.body} (machine #{machine_id} state: #{read || 'unreadable'})", cause: error)
          end
        end
      end
    end
  end
end
