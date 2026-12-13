# frozen_string_literal: true

require 'uri'
require_relative '../backends/local'
require_relative '../core/command_plan'
require_relative '../core/part2_bridge'
require_relative '../core/utilities'
require_relative 'exec_tool'
require_relative 'task_registry'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Builds running-state and completed-state response payloads for `wait_for_task`.
        module WaitResponseBuilder
          class << self
            def build_running_response(ctx, info)
              grown_to, still_writing = measure_log_growth(ctx.backend, info[:task_id])
              so_far = read_running_slice(ctx.backend, info[:task_id], info[:log])
              mark_inline_if_shown(info[:task_id], so_far)
              progress = build_progress_sentence(info, so_far, still_writing, grown_to)
              mid_run = info[:mid_run_note] ? " #{info[:mid_run_note]}" : ''
              assemble_running(ctx, info, { so_far:, still_writing:, progress:, mid_run: })
            end

            def build_diagnostic_yield_note(ctx, task_id, read_log, found, opts)
              return deployed_diagnostic_note unless opts[:local]

              stop_cmd = TaskStateHelpers.task_stop_command(ctx.backend, task_id)
              tail = if found
                       extra = { taskId: task_id, log: read_log, stop: '', universal: nil, editsInvalidateRun: true }
                       extra[:run] = opts[:started] if opts[:started]
                       "\n#{Utilities.repeating_failure_note(found, extra)}"
                     else
                       ''
                     end
              local_diagnostic_note(stop_cmd, tail)
            end
          end

          # Samples the live log and describes ongoing work.
          module RunningResponse
            private

            def measure_log_growth(backend, task_id)
              grown_to = read_log_bytes(backend, task_id)
              last_size = TaskRegistry.log_bytes_by_task[task_id]
              TaskRegistry.log_bytes_by_task[task_id] = grown_to unless grown_to.nil?
              still = !grown_to.nil? && (last_size.nil? ? grown_to.positive? : grown_to > last_size)
              [grown_to, still]
            end

            def read_log_bytes(backend, task_id)
              return nil unless TaskRegistry::TASK_ID.match?(task_id)

              own = TaskRegistry.output_file_by_task[task_id]
              own_arg = own ? " #{UtilitiesRedaction.shell_quote(own)}" : ''
              res = Backends::BackendAdapter.run(backend, "cat /tmp/#{task_id}.log#{own_arg} 2>/dev/null | wc -c",
                                                 { timeout: 5_000 })
              trimmed = res[:stdout].strip
              /\A\d+\z/.match?(trimmed) ? trimmed.to_i : nil
            rescue StandardError
              nil
            end

            def read_running_slice(backend, task_id, log)
              cmd = Utilities.running_output_slice_command(log, TaskRegistry.output_file_by_task[task_id])
              Backends::BackendAdapter.run(backend, cmd, { timeout: 5_000 })[:stdout]
            rescue StandardError
              ''
            end

            def mark_inline_if_shown(task_id, so_far)
              return if TaskRegistry.inline_failures_by_task.include?(task_id)

              TaskRegistry.inline_failures_by_task.add(task_id) if Utilities.log_shows_inline_failure_bodies?(so_far)
            end

            def build_progress_sentence(info, so_far, still_writing, grown_to)
              TaskProgressHelpers.running_note(
                TaskProgressHelpers.wait_progress_clauses(
                  { taskId: info[:task_id], slice: so_far, stillWriting: still_writing, bytes: grown_to,
                    ceilingMs: info[:ceiling], waitedMs: info[:waited_before] + info[:waited_ms],
                    observationMs: [info[:budget_ms], info[:waited_ms]].min }
                )
              )
            end

            def assemble_running(ctx, info, state)
              res = { taskId: info[:task_id], status: 'running', waitedMs: info[:waited_ms] }
              res[:outputSoFar] = ctx.sanitize_output(state[:so_far]) unless state[:so_far].strip.empty?
              res[:note] = running_note(info, state)
              res
            end

            def running_note(info, state)
              duration = info[:waited_before] + info[:waited_ms]
              unless state[:still_writing] && duration >= TaskRegistry.stuck_after_ms
                return regular_running_note(info,
                                            state)
              end

              TaskRegistry.waited_by_task[info[:task_id]] = 0
              "#{state[:progress]} Call wait_for_task again to keep waiting — it returns the moment " \
                "the command ends and reports the failures as they appear.#{state[:mid_run]}"
            end

            def regular_running_note(info, state)
              "#{state[:progress]} Call wait_for_task again to keep waiting — its result carries the log output. " \
                "#{running_slice_hint(info[:task_id], info[:read_log], state[:so_far])}" \
                "#{running_edit_guidance(info[:started])}#{state[:mid_run]}"
            end

            def running_slice_hint(task_id, read_log, so_far)
              if so_far.strip.empty?
                return "Nothing has been printed yet — `grep -n '✘' #{read_log} | head -40` " \
                       'lists failures as they appear. '
              end

              "outputSoFar is the failure lines so far (up to #{UtilitiesConstants::RUNNING_FAILURE_LINES}) and then " \
                "the end of the log, not the whole run — `grep -n '✘' #{read_log} | head -40` lists every failure, " \
                "`grep -n -A 20 '<test name>' #{read_log}` reads one failure's error: #{inline_failure_hint(task_id)}"
            end

            def inline_failure_hint(task_id)
              if TaskRegistry.inline_failures_by_task.include?(task_id)
                "this run writes each failure's own report into the log as that test fails, " \
                  'right under its ✘ line, not only in the summary at the end. '
              else
                "this run prints each failure's error only in the summary at the end; " \
                  'until then the ✘ rows are all there is. '
              end
            end

            def running_edit_guidance(started)
              target = started ? suite_target_of(started[:command]) : nil
              if started && target != 'local'
                'Meanwhile fix what it has already named: this run tests the deployed build, so editing app/src or ' \
                  'api/src now does not change what it tests — fix the causes it has already named while it walks, ' \
                  'run nothing against the app until it ends, then deploy once.'
              else
                'Meanwhile do work that leaves the code under test alone (read the failures so far, plan the fixes): ' \
                  'editing app/src or api/src now changes the code the run is testing, and its result no longer counts.'
              end
            end

            def suite_target_of(command)
              Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :suite_command_target, command) do
                Part2Fallbacks.suite_command_target(command)
              end
            end
          end

          extend RunningResponse

          # Collects completed output and formats the result, including interrupted runs.
          module CompletedResponse
            def build_completed_response(ctx, info)
              task_id, log = info.values_at(:task_id, :log)
              output, own_file = read_completed_output(ctx.backend, task_id, log)
              run = completed_run(task_id)
              report = read_task_report(ctx, task_id)
              causes = ctx.finished_failure_causes(output, run&.merge(log: own_file || log))
              cut = detect_completed_cut(task_id, run, info[:exit_code], output)
              return format_completed_cut(ctx, info, output, cut, { report:, causes: }) if cut

              format_completed_normal(ctx, info, output, run, { own_file:, report:, causes: })
            end

            private

            def completed_run(task_id)
              record = TaskRegistry.run_by_task[task_id]
              return unless record&.[](:cwd)

              { command: CommandPlan.logical_command_text(record[:command]), cwd: record[:cwd] }
            end

            def read_completed_output(backend, task_id, log)
              output = safe_read(backend, log)
              own_file = TaskRegistry.output_file_by_task[task_id]
              if own_file && output.strip.length < 2000
                own_text = safe_read(backend, own_file)
                unless own_text.strip.empty?
                  prefix = output.strip.empty? ? '' : "#{output.rstrip}\n"
                  output = "#{prefix}#{own_text}"
                end
              end
              [output, own_file]
            end

            def safe_read(backend, path)
              Backends::BackendAdapter.read_file(backend, path)
            rescue StandardError
              ''
            end

            def read_task_report(ctx, task_id)
              path = TaskRegistry.report_by_task[task_id]
              return nil if path.nil?

              TaskStateHelpers.read_playwright_run_report(ctx.backend, path, ctx.method(:sanitize_output))
            end

            def detect_completed_cut(task_id, run, exit_code, output)
              started_ms = TaskProgressHelpers.task_started_at(task_id)
              return nil unless run && !started_ms.nil?

              Part2Bridge.call_part2(:Analysis, :CutRun, :command_cut_run,
                                     run[:command], { exitCode: exit_code, stdout: output, stderr: '' },
                                     ExecHelpers.now_ms - started_ms, 0, output) { nil }
            end

            def format_completed_cut(ctx, info, output, cut, meta)
              sentence = Part2Bridge.call_part2(:Analysis, :CutRun, :cut_run_sentence, cut) { '' }
              res = { taskId: info[:task_id], status: ExecHelpers.cut_at_budget_status,
                      exitCode: cut[:exitCode], waitedMs: info[:waited_ms], cutRun: cut,
                      **ctx.finished_notes([sentence, meta[:causes]], meta[:causes]),
                      stdout: completed_stdout(ctx, output) }
              attach_completed_tail(res, output, info[:log], meta[:report])
            end

            def format_completed_normal(ctx, info, output, run, meta)
              placement = completed_placement(run)
              reported = Part2Bridge.call_part2(:Analysis, :CutRun, :suite_run_exit_code,
                                                info[:exit_code], output, placement[:piped]) { info[:exit_code] }
              res = { taskId: info[:task_id], status: 'completed', exitCode: reported, waitedMs: info[:waited_ms],
                      **completed_notes(ctx, info, meta, placement, reported), stdout: completed_stdout(ctx, output) }
              attach_completed_tail(res, output, info[:log], meta[:report])
            end

            def completed_placement(run)
              return { piped: false, unplaced: false } unless run

              Utilities.suite_run_pipeline_placement(run[:command])
            end

            def completed_notes(ctx, info, meta, placement, reported)
              ended = info[:ended_without_code]
              exit_note = if ended
                            ended_without_code_note(ended, meta[:own_file])
                          else
                            TaskStateHelpers.suite_exit_code_note(placement, reported)
                          end
              ctx.finished_notes([meta[:causes], exit_note], meta[:causes])
            end

            def completed_stdout(ctx, output)
              ctx.sanitize_output(Utilities.truncate_middle(output, UtilitiesConstants::MAX_OUTPUT_SIZE))
            end

            def ended_without_code_note(ended_without_code, own_file)
              return nil unless ended_without_code

              own = own_file ? ", and its own output (#{own_file}) is the result below" : ''
              "It ended without writing an exit code — its process is gone#{own}. " \
                'Read that result; do not wait on this task again.'
            end

            def attach_completed_tail(res, output, log, report)
              if output.length > UtilitiesConstants::MAX_OUTPUT_SIZE
                res[:truncated] = true
                res[:fullOutput] = log
              end
              res[:runReport] = report unless report.nil?
              res
            end
          end

          extend CompletedResponse

          # Explains what the caller can do after a diagnostic yields an early failure.
          module DiagnosticNotes
            private

            def local_diagnostic_note(stop_cmd, tail)
              'A test in this local diagnostic has failed on its final attempt. This is partial output, not a ' \
                'completed result; the task is still running against mutable local source. While it runs, editing ' \
                'app/src or api/src now changes the code the run is testing, and its result no longer counts. ' \
                'Read the failure and plan its fix now. Before editing app source, either collect the completed ' \
                'run with `wait_for_task`, or stop this diagnostic and collect its stopped result: ' \
                "`exec_command: #{stop_cmd}`. A stopped diagnostic is not a passing suite proof. Do not start " \
                "another test run against this app until this task ends.#{tail}"
            end

            def deployed_diagnostic_note
              'A test in this run has failed on its final attempt, so this deployed run will not pass. This is ' \
                'partial log output, not a completed result: leave the task running while you fix and collect any ' \
                'new causes it exposes. Local edits do not change this deployed build, so start on this failure now: ' \
                'read the failing spec and the code it drives, and fix it while the run keeps walking. ' \
                "#{deployment_replacement_note}"
            end

            def deployment_replacement_note
              'Once every known cause is fixed, deploy now. When a newer deployment of this project lands, the ' \
                'platform stops its own superseded proof, keeps its results as diagnosis, and starts the new proof. ' \
                'Collect the platform-started task with `wait_for_task`; do not stop it or start its replacement by ' \
                'hand. A user-started run or a run against another host is left running; collect that run before ' \
                'starting another browser walk. Do not start a second test run while this task is running. ' \
                'Its remaining tests stay unmeasured; hand-back still requires the full supplied suite ' \
                'against the new deployed build to pass with its own settings.'
            end
          end
          extend DiagnosticNotes
        end

        # Handles mid-run repeating-cause polling, step changes, and early-yield diagnostics during `wait_for_task`.
        class WaitCauseInspector
          def initialize(ctx, state)
            @ctx = ctx
            @state = state
            @task_id = state[:task_id]
          end

          def inspect_tick
            raw_log = fetch_cause_log
            return nil if raw_log.nil?

            step = CommandPlan.command_step_view(@state[:executed_command], raw_log)
            update_step_state(step)
            return nil if skip_cause_look?(step)

            evaluate_step(step)
          end

          private

          def fetch_cause_log
            cmd = Utilities.running_cause_command(
              @state[:log], TaskRegistry.output_file_by_task[@task_id], @state[:executed_command]
            )
            Backends::BackendAdapter.run(@ctx.backend, cmd, { timeout: 10_000 })[:stdout]
          rescue StandardError
            nil
          end

          def update_step_state(step)
            identity = step[:stepKey] || step[:command]
            prev = TaskRegistry.diagnostic_step_by_task[@task_id]
            reset_step_diagnostics if !prev.nil? && prev != identity
            TaskRegistry.diagnostic_step_by_task[@task_id] = identity
            @state[:started] = resolve_step_started(step)
          end

          def reset_step_diagnostics
            TaskRegistry.repeating_cause_noted.delete(@task_id)
            TaskRegistry.mid_run_lead_noted.delete(@task_id)
            TaskRegistry.inline_failures_by_task.delete(@task_id)
            @state[:mid_run_note] = nil
            @state[:task_record]&.[](:diagnosticCauses)&.clear
          end

          def resolve_step_started(step)
            cwd = @state[:task_record]&.[](:cwd)
            if step[:command].to_s.empty? || (cwd.nil? && !CommandPlan.command_plan(@state[:executed_command]))
              return nil
            end

            { command: step[:command], cwd: cwd || @ctx.root }
          end

          def skip_cause_look?(step)
            (CommandPlan.command_plan(@state[:executed_command]) && step[:command].to_s.empty?) ||
              TaskRegistry.repeating_cause_noted.include?(@task_id)
          end

          def evaluate_step(step)
            cause_log = step[:output]
            yield_diag, local_diag = diagnostic_flags(step[:command])
            ensure_task_record if yield_diag && @state[:task_record].nil?
            mark_inline_bodies(cause_log)
            found = Utilities.repeating_failure(cause_log)
            early = check_universal_stop(step, cause_log, found)
            return early if early

            diag = check_yield_diagnostic(step[:command], cause_log, found, { yield_diag:, local_diag: })
            diag || record_mid_run_lead(found)
          end

          def diagnostic_flags(step_cmd)
            run_target = suite_target_of(step_cmd)
            no_retries = Part2Bridge.call_part2(:Playwright, :TraceArtifacts, :names_no_retries?, step_cmd) { false }
            local = @state[:budget_ms] > 30_000 && run_target == 'local' && no_retries
            target = @state[:diagnostic_target]
            deployed = !target.nil? && run_target != 'local' && run_target == target
            [Utilities.suite_run_command?(step_cmd) && (local || deployed), local]
          end

          def ensure_task_record
            @state[:task_record] = { command: @state[:executed_command] }
            TaskRegistry.record_run(@task_id, @state[:task_record])
          end

          def mark_inline_bodies(cause_log)
            return if TaskRegistry.inline_failures_by_task.include?(@task_id)

            TaskRegistry.inline_failures_by_task.add(@task_id) if Utilities.log_shows_inline_failure_bodies?(cause_log)
          end

          def check_universal_stop(step, cause_log, found)
            universal = step[:complete] ? Utilities.universal_cause(cause_log, found, step[:command]) : nil
            stop_cause = Utilities.early_return_cause(found, universal)
            return nil unless stop_cause

            build_early_stop(found, stop_cause)
          end

          # Tracks diagnostic causes and constructs responses for early results.
          module DiagnosticResults
            private

            def build_early_stop(found, stop_cause)
              noted = found || { count: stop_cause[:count], message: nil, seconds: nil,
                                 tests: stop_cause[:tests] || [] }
              TaskRegistry.repeating_cause_noted.add(@task_id)
              early_ms = record_elapsed_wait
              opts = { taskId: @task_id, log: @state[:read_log],
                       stop: TaskStateHelpers.task_stop_command(@ctx.backend, @task_id), universal: stop_cause }
              opts[:run] = @state[:started] if @state[:started]
              { action: :return,
                result: { taskId: @task_id, status: 'repeating_failure', waitedMs: early_ms,
                          note: Utilities.repeating_failure_note(noted, opts) } }
            end

            def record_elapsed_wait
              early_ms = ExecHelpers.now_ms - @state[:started_at]
              TaskRegistry.waited_by_task[@task_id] = @state[:waited_before] + early_ms
              early_ms
            end

            def check_yield_diagnostic(step_cmd, cause_log, found, flags)
              return nil unless flags[:yield_diag] && @state[:task_record]

              final_causes = collect_final_causes(step_cmd, cause_log, flags[:local_diag])
              earlier = @state[:task_record][:diagnosticCauses]
              return nil unless final_causes.any? { |c| !earlier&.include?(c) }

              yield_fresh_causes(cause_log, final_causes, found, flags[:local_diag])
            end

            def collect_final_causes(step_cmd, cause_log, local_diag)
              final_causes = []
              excluded = Array(@ctx.excluded_test_titles&.call)
              Utilities.log_shows_inline_failure_bodies?(
                cause_log, excluded,
                { finalOnly: true, noRetries: names_no_retries?(step_cmd), excludeTestBudget: !local_diag,
                  onCause: ->(cause) { final_causes << cause } }
              )
              final_causes
            end

            def names_no_retries?(command)
              Part2Bridge.call_part2(:Playwright, :TraceArtifacts, :names_no_retries?, command) { false }
            end

            def yield_fresh_causes(cause_log, final_causes, found, local_diag)
              code = @state[:read_exit].call
              return { action: :completed, exit_code: code } unless code.nil?

              seen = (@state[:task_record][:diagnosticCauses] ||= Set.new)
              fresh = final_causes.reject { |c| seen.include?(c) }
              return nil if fresh.empty?

              fresh.each { |c| seen.add(c) }
              build_diagnostic_return(cause_log, fresh, found, local_diag)
            end

            def build_diagnostic_return(cause_log, fresh, found, local_diag)
              early_ms = record_elapsed_wait
              note = WaitResponseBuilder.build_diagnostic_yield_note(
                @ctx, @task_id, @state[:read_log], found, { local: local_diag, started: @state[:started] }
              )
              { action: :return,
                result: { taskId: @task_id, status: 'running', waitedMs: early_ms,
                          outputSoFar: @ctx.sanitize_output(Utilities.truncate_middle(cause_log, UtilitiesConstants::MAX_OUTPUT_SIZE)),
                          newFailureCauses: fresh.map { |c| @ctx.sanitize_output(c) }, note: } }
            end

            def record_mid_run_lead(found)
              return unless found
              return if TaskRegistry.mid_run_lead_noted.include?(@task_id) && @state[:mid_run_note].nil?

              TaskRegistry.mid_run_lead_noted.add(@task_id)
              @state[:mid_run_note] = Utilities.repeating_failure_note(found, mid_run_options)
              nil
            end

            def mid_run_options
              started = @state[:started]
              opts = { taskId: @task_id, log: @state[:read_log], stop: '', universal: nil }
              opts[:run] = started if started
              opts[:editsInvalidateRun] = true if started.nil? || suite_target_of(started[:command]) == 'local'
              opts
            end
          end

          include DiagnosticResults

          def suite_target_of(command)
            Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :suite_command_target, command) do
              Part2Fallbacks.suite_command_target(command)
            end
          end
        end

        # Main `wait_for_task` poll loop with ownership verification and restart recovery.
        class WaitTaskRunner
          def initialize(ctx, input)
            @ctx = ctx
            @input = input
            raw_id = Support.lookup(input, :taskId)
            @task_id = raw_id.is_a?(String) ? raw_id.strip : ''
          end

          def execute
            foreign = check_foreign_task
            return foreign if foreign

            recovered = recover_task_metadata
            return invalid_task_id_error unless TaskRegistry::TASK_ID.match?(@task_id)

            run_wait_loop(recovered)
          end

          private

          def check_foreign_task
            return nil unless TaskRegistry::TASK_ID.match?(@task_id)

            owned = TaskStateHelpers.owned_task_ids(@ctx.backend, [@task_id])
            return nil unless owned && !owned.include?(@task_id)

            unknown_task_response
          end

          def unknown_task_response
            recent = TaskRegistry.recent_run_ids(64)
            mine = TaskStateHelpers.owned_task_ids(@ctx.backend, recent) || Set.new
            list = recent.select { |id| mine.include?(id) }.reverse
            tail = if list.empty?
                     'this project has launched no background task.'
                   else
                     "the ids this project launched are: #{list.map { |id| "`#{id}`" }.join(', ')}."
                   end
            { taskId: @task_id, status: 'unknown',
              note: "No background task `#{@task_id}` was started in this project — #{tail}" }
          end

          def recover_task_metadata
            return nil unless !TaskRegistry.output_file_by_task.key?(@task_id) &&
                              !TaskRegistry.output_file_probed.include?(@task_id) &&
                              TaskRegistry::TASK_ID.match?(@task_id)

            TaskRegistry.output_file_probed.add(@task_id)
            recover_from_script
          end

          def recover_from_script
            script = Backends::BackendAdapter.read_file(@ctx.backend, "/tmp/#{@task_id}.sh")
            target = Utilities.output_redirect_target(script)
            TaskRegistry.output_file_by_task[@task_id] = Support.posix_resolve(@ctx.root, target) if target
            if Part2Bridge.call_part2(:Analysis, :CommandPosition, :ends_in_background?, script) { false }
              TaskRegistry.detached_by_task.add(@task_id)
            end
            recover_report_path(script)
            script
          rescue StandardError
            nil
          end

          def recover_report_path(script)
            expected = Part2Bridge.call_part2(:Playwright, :Report, :playwright_report_path_for, @task_id) do
              "/tmp/#{@task_id}#{ExecHelpers.playwright_report_suffix}"
            end
            return if TaskRegistry.report_by_task.key?(@task_id)
            return unless Part2Bridge.call_part2(:Playwright, :Report, :command_writes_report_to?,
                                                 script, expected) { false }

            TaskRegistry.report_by_task[@task_id] = expected
          end

          def invalid_task_id_error
            { error: 'taskId must be the id a run_in_background command returned (it looks like `mol-bg-…`).' }
          end

          # Polls an owned task and returns a running, completed, or diagnostic response.
          module Polling
            private

            def run_wait_loop(recovered)
              state = build_loop_state(recovered)
              early = poll_until_done(state)
              return early if early

              record_wait_duration(state)
              if state[:exit_code].nil? && !state[:ended_without_code]
                return WaitResponseBuilder.build_running_response(@ctx, state)
              end

              WaitResponseBuilder.build_completed_response(@ctx, state)
            end

            def record_wait_duration(state)
              waited_ms = ExecHelpers.now_ms - state[:started_at]
              TaskRegistry.waited_by_task[@task_id] = state[:waited_before] + waited_ms
              state[:waited_ms] = waited_ms
            end

            def build_loop_state(recovered)
              log = "/tmp/#{@task_id}.log"
              record, exec_cmd = run_record(recovered)
              { task_id: @task_id, log:, read_log: TaskRegistry.output_file_by_task[@task_id] || log,
                ceiling: @ctx.wait_ceiling_ms, budget_ms: compute_budget_ms, started_at: ExecHelpers.now_ms,
                waited_before: TaskRegistry.waited_by_task[@task_id] || 0,
                task_record: record, executed_command: exec_cmd, started: initial_started(record),
                diagnostic_target: parse_diagnostic_target, mid_run_note: nil,
                read_exit: method(:read_exit_file), exit_code: read_exit_file, ended_without_code: false }
            end

            def run_record(recovered)
              record = TaskRegistry.run_by_task[@task_id]
              command = record&.[](:command) || recovered || ''
              if record.nil? && CommandPlan.command_plan(command)
                record = { command: }
                TaskRegistry.record_run(@task_id, record)
              end
              [record, command]
            end

            def compute_budget_ms
              req = Support.numeric_value(Support.lookup(@input, :timeout))
              !req.nil? && req.positive? ? [req, @ctx.wait_ceiling_ms].min : @ctx.wait_ceiling_ms
            end

            def initial_started(record)
              return nil unless record && !record[:cwd].nil?

              { command: CommandPlan.logical_command_text(record[:command]), cwd: record[:cwd] }
            end
          end

          include Polling

          def parse_diagnostic_target
            target = @ctx.yield_on_first_failure_for&.call(@task_id)
            return nil unless target.is_a?(String) && !target.empty?

            uri = URI.parse(target)
            return nil unless %w[http https].include?(uri.scheme)

            diagnostic_host(uri)
          rescue StandardError
            nil
          end

          def diagnostic_host(uri)
            host = uri.host.downcase
            port = uri.port
            port && port != uri.default_port ? "#{host}:#{port}" : host
          end

          def read_exit_file
            return nil if TaskRegistry.detached_by_task.include?(@task_id)

            TaskStateHelpers.exit_code_in(Backends::BackendAdapter.read_file(@ctx.backend, "/tmp/#{@task_id}.exit"))
          rescue StandardError
            nil
          end

          # Waits for exit, a terminal process state, or an actionable diagnosis.
          module PollLoop
            private

            def poll_until_done(state)
              last_cause, last_end = initial_poll_times(state[:started_at])
              inspector = WaitCauseInspector.new(@ctx, state)
              while poll_pending?(state)
                sleep_poll_interval(state)
                break unless (state[:exit_code] = read_exit_file).nil?

                last_end, ended = maybe_probe_end(state, last_end)
                break if ended

                last_cause, early = maybe_inspect_cause(inspector, state, last_cause)
                return early if early
              end
            end

            def initial_poll_times(started)
              [started - TaskRegistry.repeating_cause_look_ms, started - TaskRegistry::TASK_END_LOOK_MS]
            end

            def poll_pending?(state)
              state[:exit_code].nil? && (ExecHelpers.now_ms - state[:started_at]) < state[:budget_ms]
            end

            def sleep_poll_interval(state)
              remaining = state[:budget_ms] - (ExecHelpers.now_ms - state[:started_at])
              delay_ms = [TaskRegistry::TASK_POLL_MS, remaining].min
              sleep(delay_ms / 1000.0) if delay_ms.positive?
            end

            def maybe_probe_end(state, last_end)
              return [last_end, false] if ExecHelpers.now_ms - last_end < TaskRegistry::TASK_END_LOOK_MS

              now = ExecHelpers.now_ms
              end_state = TaskStateHelpers.task_end_state(@ctx.backend, @task_id)
              return [now, false] unless end_state[:ended]

              state[:exit_code] = end_state[:exitCode]
              state[:ended_without_code] = end_state[:exitCode].nil?
              [now, true]
            end

            def maybe_inspect_cause(inspector, state, last_cause)
              return [last_cause, nil] if ExecHelpers.now_ms - last_cause < TaskRegistry.repeating_cause_look_ms

              now = ExecHelpers.now_ms
              outcome = inspector.inspect_tick
              return [now, nil] unless outcome
              return [now, outcome[:result]] if outcome[:action] == :return

              state[:exit_code] = outcome[:exit_code]
              [now, nil]
            end
          end

          include PollLoop
        end

        # Entrypoint for `wait_for_task`.
        module WaitTool
          class << self
            def wait_for_task(ctx, input)
              WaitTaskRunner.new(ctx, input).execute
            end
          end
        end
      end
    end
  end
end
