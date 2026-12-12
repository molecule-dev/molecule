# frozen_string_literal: true

require 'securerandom'
require_relative '../backends/local'
require_relative '../core/inline_script'
require_relative '../core/input_normalizer'
require_relative '../core/part2_bridge'
require_relative '../core/schemas'
require_relative '../core/server_command'
require_relative '../core/sleep_peek'
require_relative '../core/utilities'
require_relative 'task_registry'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Shared constants and helpers for `exec_command`.
        module ExecHelpers
          BACKGROUND_SCRIPT_SHELL = 'bash'
          OVER_CEILING_GRACE_MS = 45_000
          CEILING_FITTED_SLACK_SECONDS = 30
          CEILING_NOTE_MIN_USED = 0.5
          SPLIT_WORK_ADVICE = 'Run a smaller unit per command (one test file, one build step) instead of chaining ' \
                              'a build and a whole suite.'
          SUITE_OVER_BUDGET_ADVICE = 'A test suite is not a bigger unit to split: stopped here it reports no tally ' \
                                     'at all, so nothing in this result says which test or request never finished — ' \
                                     'run it in the background (`run_in_background`, then `wait_for_task`), which ' \
                                     'takes it off this budget and writes its output to a log, and read that log ' \
                                     "(or the app's own log) for what it was waiting on."

          class << self
            def suite_budget_field(outcome)
              field = {}
              field.merge!(applied_budget(outcome))
              values = field.key?(:config) ? outcome[:values].dup : {}
              field[:values] = values unless values.empty?
              drift = residual_drift(outcome, values)
              field[:drift] = drift unless drift.empty?
              field.empty? ? {} : { suiteBudget: field }
            end

            def apply_suite_budget(ctx, command, cwd)
              outcome = { pinned: [], config: nil, values: {}, drift: {} }
              return [command, nil, outcome] unless ctx.suite_budget && Utilities.playwright_run_command?(command)

              pin = safe_suite_budget(ctx.suite_budget, command, cwd)
              return [command, nil, outcome] if pin.nil?

              command = place_budget_flags_and_config(command, pin, outcome)
              [command, Support.lookup(pin, :note), outcome]
            end

            def over_ceiling?(ctx, command, declared_seconds, ceiling_seconds)
              return false if ctx.command_budget_ms.nil?

              withheld = Utilities.output_withheld_until_exit?(command) &&
                         (declared_seconds > ceiling_seconds || Utilities.playwright_run_command?(command))
              redirected_pw = Utilities.playwright_run_command?(command) &&
                              !Utilities.output_redirect_target(command).nil?
              withheld || redirected_pw
            end

            def now_ms
              (Time.now.to_f * 1000).to_i
            end

            def mint_id(prefix)
              "#{prefix}-#{now_ms.to_s(36)}-#{SecureRandom.hex(3)}"
            end

            def cut_at_budget_status
              Part2Bridge.constant_part2(:Analysis, :CutRun, :CUT_AT_BUDGET, Part2Bridge::CUT_AT_BUDGET)
            end

            def playwright_report_suffix
              Part2Bridge.constant_part2(:Playwright, :Report, :PLAYWRIGHT_REPORT_SUFFIX,
                                         Part2Bridge::PLAYWRIGHT_REPORT_SUFFIX)
            end

            private

            def applied_budget(outcome)
              pinned, config = outcome.values_at(:pinned, :config)
              applied = { config: }.compact
              applied[:pinned] = pinned.dup unless pinned.empty?
              applied
            end

            def residual_drift(outcome, values)
              carried = outcome[:pinned].to_set { |f| f[2..].to_s.split('=', 2).first.to_s }
              values.each_key { |k| carried.add(k.to_s) }
              outcome[:drift].reject { |k, _| carried.include?(k.to_s) }
            end

            def safe_suite_budget(hook, command, cwd)
              hook.call(command, cwd)
            rescue StandardError
              nil
            end

            def place_budget_flags_and_config(command, pin, outcome)
              command = place_budget_flags(command, Array(Support.lookup(pin, :flags)), outcome)
              cfg = Support.lookup(pin, :config)
              command = place_derived_config(command, cfg, outcome) if cfg.is_a?(String) && !cfg.empty?
              outcome[:values] = Support.lookup(pin, :values) || {}
              outcome[:drift] = Support.lookup(pin, :drift) || {}
              command
            end

            def place_budget_flags(command, flags, outcome)
              return command if flags.empty?

              pinned = Utilities.suite_run_budget_command(command, flags)
              outcome[:pinned] = pinned[:placed]
              pinned[:command]
            end

            def place_derived_config(command, cfg, outcome)
              configured = Utilities.suite_run_config_command(command, cfg)
              return command unless configured[:placed]

              outcome[:config] = cfg
              configured[:command]
            end
          end
        end

        # Handles detached (`run_in_background` or `over_ceiling`) execution and grace polling.
        class BackgroundLaunchRunner
          def initialize(ctx, state)
            @ctx = ctx
            @state = state
            @id = ExecHelpers.mint_id('mol-bg')
            @log = "/tmp/#{@id}.log"
            @exit_file = "/tmp/#{@id}.exit"
            @script = "/tmp/#{@id}.sh"
          end

          def execute
            command, lifted_note = lift_timeout_if_needed(@state[:command])
            streaming = prepare_streaming(command, lifted_note)
            return { error: streaming[:error] } if streaming[:error]

            launch_and_handle_grace(command, streaming)
          rescue StandardError => e
            { error: "Could not start the background command: #{e.message}" }
          end

          private

          # Prepares a background command and its streamed output before launch.
          module StreamingPreparation
            private

            def lift_timeout_if_needed(command)
              if @state[:over_ceiling] && !@state[:explicit_bg]
                lifted = Utilities.without_suite_timeout(command)
                return [lifted[:command], timeout_dropped_note(lifted[:seconds], nil)]
              end
              return [command, nil] unless @state[:explicit_bg] && Utilities.suite_run_command?(command)

              lift_explicit_bg_timeout(command)
            end

            def lift_explicit_bg_timeout(command)
              cand = Utilities.without_suite_timeout(command)
              return [command, nil] unless cand[:seconds]&.positive?

              measured = safe_suite_run_ms(command)
              fits = fits_ceiling?(cand[:seconds])
              shorter = shorter_than_walk?(cand[:seconds], measured)
              return [command, nil] unless fits || shorter

              [cand[:command], timeout_dropped_note(cand[:seconds], shorter ? measured : nil)]
            end

            def fits_ceiling?(secs)
              @state[:ceiling_seconds].positive? && secs <= @state[:ceiling_seconds] + ExecHelpers::CEILING_FITTED_SLACK_SECONDS
            end

            def shorter_than_walk?(secs, measured)
              measured.is_a?(Numeric) && measured.to_f.finite? && measured.positive? && (secs * 1000) < measured
            end

            def safe_suite_run_ms(command)
              @ctx.suite_run_ms&.call(command, @state[:cwd])
            rescue StandardError
              nil
            end

            def timeout_dropped_note(secs, whole_run_ms)
              return nil if secs.nil?

              if whole_run_ms
                "Dropped your `timeout #{secs}` from the suite run: a whole walk takes " \
                  "~#{TaskProgressHelpers.duration_text(whole_run_ms)} and runs in the background, where it is " \
                  'bounded by `wait_for_task` and the turn’s deadline — the bound would only have killed the walk.'
              else
                "Dropped your `timeout #{secs}` from the suite run: in the background it is bounded by " \
                  '`wait_for_task` and the turn’s deadline, not by this tool’s ceiling, so the bound you wrote ' \
                  'would only have killed the walk.'
              end
            end

            def prepare_streaming(command, lifted_note)
              report_path = Part2Bridge.call_part2(:Playwright, :Report, :playwright_report_path_for, @id) do
                "/tmp/#{@id}#{ExecHelpers.playwright_report_suffix}"
              end
              platform_proof = Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :platform_proof_launch?,
                                                      @state[:input]) { false }
              streaming = Utilities.streaming_background_command(
                command, { approvedExclusions: @state[:excluded], platformProof: platform_proof }, report_path
              )
              return streaming if streaming[:error]

              finalize_streaming(streaming, lifted_note)
            end

            def finalize_streaming(streaming, lifted_note)
              TaskRegistry.report_by_task[@id] = streaming[:reportPath] if streaming[:reportPath]
              if Part2Bridge.call_part2(:Analysis, :CommandPosition, :ends_in_background?, streaming[:command]) do
                false
              end
                streaming[:command] = "#{streaming[:command]}\nwait \"$!\""
              end
              streaming[:changes].unshift(*[lifted_note,
                                            *@state.values_at(:request_scope_note, :traced_change)].compact)
              streaming
            end
          end

          include StreamingPreparation

          def launch_and_handle_grace(command, streaming)
            prioritized = Utilities.suite_run_priority_launch(
              streaming[:command],
              "#{ExecHelpers::BACKGROUND_SCRIPT_SHELL} #{@script} > #{@log} 2>&1; echo $? > #{@exit_file}"
            )
            own_file = register_task_and_write_scripts(streaming[:command])
            launched_at = launch_detached(prioritized[:launch])
            grace = maybe_wait_grace(command, streaming, own_file, launched_at)
            return grace if grace

            build_started_response(streaming, prioritized, own_file)
          end

          def register_task_and_write_scripts(script_cmd)
            own_target = Utilities.output_redirect_target(script_cmd)
            own_file = own_target.nil? ? nil : Support.posix_resolve(@state[:cwd], own_target)
            TaskRegistry.output_file_by_task[@id] = own_file if own_file
            TaskRegistry.record_run(@id, { command: script_cmd, cwd: @state[:cwd] })
            TaskRegistry.record_launched(@ctx.backend, @id)
            write_background_files(script_cmd)
            own_file
          end

          def write_background_files(script_cmd)
            script_text = "#{script_cmd}\n"
            Backends::BackendAdapter.write_file(@ctx.backend, @script, script_text)
            Backends::BackendAdapter.write_file(@ctx.backend, TaskStateHelpers.task_stop_file(@id),
                                                TaskStateHelpers.task_stop_script(@id))
            @ctx.prepare_background_script&.call(@script, script_text)
          end

          def launch_detached(launch_cmd)
            launched_at = ExecHelpers.now_ms
            Backends::BackendAdapter.run(
              @ctx.backend,
              "nohup sh -c #{UtilitiesRedaction.shell_quote(launch_cmd)} > /dev/null 2>&1 & echo $! > /tmp/#{@id}.pid",
              { cwd: @state[:cwd], timeout: 15_000 }
            )
            launched_at
          end

          # Collects a completed background command's result during the initial grace period.
          module GraceResult
            private

            def maybe_wait_grace(command, streaming, own_file, launched_at)
              return nil unless @state[:over_ceiling] && !@state[:explicit_bg]

              grace_until = ExecHelpers.now_ms + @ctx.over_ceiling_grace_ms
              while ExecHelpers.now_ms < grace_until
                code = safe_read_exit_code
                return build_grace_result(command, streaming, own_file, launched_at, code) unless code.nil?

                sleep(1.5)
              end
              nil
            end

            def safe_read_exit_code
              TaskStateHelpers.exit_code_in(Backends::BackendAdapter.read_file(@ctx.backend, @exit_file))
            rescue StandardError
              nil
            end

            def build_grace_result(command, streaming, own_file, launched_at, code)
              output = safe_read_log
              stdout = @ctx.sanitize_output(Utilities.truncate_middle(output, UtilitiesConstants::MAX_OUTPUT_SIZE))
              cut = Part2Bridge.call_part2(:Analysis, :CutRun, :command_cut_run,
                                           command, { exitCode: code, stdout:, stderr: '' },
                                           ExecHelpers.now_ms - launched_at, 0, output) { nil }
              report = read_grace_report(streaming[:reportPath])
              causes = @ctx.finished_failure_causes(output, { command: streaming[:command], cwd: @state[:cwd],
                                                              log: own_file || @log })
              return format_grace_cut(command, stdout, output, cut, { report:, causes: }) if cut

              format_grace_normal(streaming, stdout, output, code, { report:, causes: })
            end

            def safe_read_log
              Backends::BackendAdapter.read_file(@ctx.backend, @log)
            rescue StandardError
              ''
            end

            def read_grace_report(report_path)
              return nil if report_path.nil?

              TaskStateHelpers.read_playwright_run_report(@ctx.backend, report_path, @ctx.method(:sanitize_output))
            end

            def format_grace_cut(command, stdout, output, cut, meta)
              res = { stdout:, stderr: '', status: ExecHelpers.cut_at_budget_status,
                      exitCode: cut[:exitCode], cutRun: cut, error: grace_cut_error(command, cut) }
              attach_truncation(res, output)
              res[:runReport] = meta[:report] unless meta[:report].nil?
              res[:note] = meta[:causes] unless meta[:causes].nil?
              res
            end

            def grace_cut_error(command, cut)
              sentence = Part2Bridge.call_part2(:Analysis, :CutRun, :cut_run_sentence, cut) { '' }
              advice = if cut[:background]
                         ''
                       elsif Utilities.suite_run_command?(command)
                         " #{ExecHelpers::SUITE_OVER_BUDGET_ADVICE}"
                       else
                         " #{ExecHelpers::SPLIT_WORK_ADVICE}"
                       end
              "#{prefix_notes}#{sentence}#{advice}"
            end

            def format_grace_normal(streaming, stdout, output, code, meta)
              placement = Utilities.suite_run_pipeline_placement(streaming[:command])
              reported = Part2Bridge.call_part2(:Analysis, :CutRun, :suite_run_exit_code,
                                                code, output, placement[:piped]) { code }
              exit_note = TaskStateHelpers.suite_exit_code_note(placement, reported)
              pipe_note = reported.nil? ? nil : pipe_exit_note(streaming[:command], reported, output)
              notes = [@state[:sleep_note], @state[:budget_note], *streaming[:changes], exit_note, meta[:causes]]
              assemble_grace_normal(stdout, output, reported, pipe_note, { notes:, **meta })
            end

            def pipe_exit_note(command, reported, output)
              Part2Bridge.call_part2(:Analysis, :PipelineExitNote, :pipeline_exit_code_note,
                                     command, reported, output) { nil }
            end

            def assemble_grace_normal(stdout, output, reported, pipe_note, meta)
              res = { stdout:, stderr: '', exitCode: reported }
              res[:exitCodeNote] = pipe_note unless pipe_note.nil?
              attach_truncation(res, output)
              res.merge!(@ctx.finished_notes(meta[:notes], meta[:causes]))
              res.merge!(ExecHelpers.suite_budget_field(@state[:budget]))
              res[:runReport] = meta[:report] unless meta[:report].nil?
              res
            end

            def attach_truncation(res, output)
              return unless output.length > UtilitiesConstants::MAX_OUTPUT_SIZE

              res[:truncated] = true
              res[:fullOutput] = @log
            end
          end

          include GraceResult

          # Formats the launch receipt and any command changes.
          module LaunchReceipt
            private

            def build_started_response(streaming, prioritized, own_file)
              res = { taskId: @id, log: @log, exitFile: @exit_file }
              slice = @state[:peeked_task]&.[](:slice).to_s
              res[:outputSoFar] = @ctx.sanitize_output(slice) unless slice.strip.empty?
              res.merge!(ExecHelpers.suite_budget_field(@state[:budget]))
              res[:note] = started_note(streaming, prioritized, own_file)
              res
            end

            def started_note(streaming, prioritized, own_file)
              "#{prefix_notes}#{over_ceiling_lead}" \
                "Started in the background. Its output is written to #{@log} and comes back as the stdout of " \
                'wait_for_task when the command finishes (read_file cannot reach /tmp). If you have other work, ' \
                'do it and check back. If you need this result before you can continue, call wait_for_task ' \
                'with this taskId: ' \
                'it returns the moment the command ends, returns early when a failure cause repeats, and reports ' \
                'progress and the failures so far — never sleep and read the log by hand.' \
                "#{streaming_changes_tail(streaming, prioritized, own_file)}"
            end

            def prefix_notes
              sleep_prefix = @state[:sleep_note] ? "#{@state[:sleep_note]} " : ''
              budget_prefix = @state[:budget_note] ? "#{@state[:budget_note]} " : ''
              "#{sleep_prefix}#{budget_prefix}"
            end

            def over_ceiling_lead
              return '' unless @state[:over_ceiling]

              if @state[:declared_seconds] > @state[:ceiling_seconds]
                "This command asks for #{@state[:declared_seconds]}s, more than this tool's " \
                  "#{@state[:ceiling_seconds]}s, and its output only appears when it ends — so it was started " \
                  'in the background instead. '
              else
                "A Playwright run can take longer than this tool's #{@state[:ceiling_seconds]}s, and behind a pipe " \
                  'its output only appears when it ends — so it was started in the background instead. '
              end
            end

            def streaming_changes_tail(streaming, prioritized, own_file)
              changes = streaming[:changes].empty? ? '' : " #{streaming[:changes].join(' ')}"
              prio = prioritized[:note] ? " #{prioritized[:note]}" : ''
              own = if own_file
                      " This command writes its own output to #{own_file}, so the task log stays empty: " \
                        'wait_for_task reads that file when the command ends and reports its progress ' \
                        'while it runs — never sleep and tail it by hand.'
                    else
                      ''
                    end
              "#{changes}#{prio}#{own}"
            end
          end

          include LaunchReceipt
        end

        # Handles foreground command execution, inline-script caps, cut-run diagnostics, and pipeline notes.
        class ForegroundExecRunner
          def initialize(ctx, state)
            @ctx = ctx
            @state = state
            @command = state[:command]
          end

          def execute
            timing = compute_timing
            reported = attach_foreground_report
            started_at = ExecHelpers.now_ms
            result = run_command(reported[:command], timing[:effective_budget_ms])
            elapsed_ms = ExecHelpers.now_ms - started_at
            format_result(result, reported[:reportPath], timing, elapsed_ms)
          rescue StandardError => e
            { error: "Command failed: #{e.message}" }
          end

          private

          def compute_timing
            inline = InlineScript.inline_local_script_command(@command)
            ceiling_ms = budget_ceiling(inline)
            budget_s = ceiling_ms ? [1, (ceiling_ms / 1000.0).round].max : 0
            req_ms = Support.numeric_value(Support.lookup(@state[:input], :timeout))
            wants_more = inline.nil? && requests_more_time?(req_ms, ceiling_ms)
            eff = effective_budget(req_ms, ceiling_ms)
            { inline:, budget_s:, req_ms:, wants_more:, effective_budget_ms: eff }
          end

          def requests_more_time?(requested, ceiling)
            !requested.nil? && requested.positive? && requested > (ceiling || 0)
          end

          def effective_budget(requested, ceiling)
            requested&.positive? && ceiling ? [requested, ceiling].min : ceiling
          end

          def budget_ceiling(inline)
            ceiling = @ctx.command_budget_ms
            return ceiling if inline.nil?

            [ceiling, InlineScript::INLINE_SCRIPT_BUDGET_MS].compact.min
          end

          def attach_foreground_report
            path = "/tmp/#{ExecHelpers.mint_id('mol-pw')}#{ExecHelpers.playwright_report_suffix}"
            Utilities.with_playwright_run_report(@command, path)
          end

          def run_command(cmd, budget_ms)
            opts = { cwd: @state[:cwd], timeout: @ctx.exec_timeout_ms }
            opts[:budgetMs] = budget_ms if budget_ms
            Backends::BackendAdapter.run(@ctx.backend, cmd, opts)
          end

          def format_result(result, report_path, timing, elapsed_ms)
            run_report = read_report(report_path)
            stdout, stderr = sanitize_streams(result)
            raw_combined = "#{result[:stdout]}\n#{result[:stderr]}"
            causes = failure_causes(raw_combined)
            cut = detect_cut(result, stdout, stderr, elapsed_ms, { timing:, raw_combined: })
            return build_cut_response(stdout, stderr, cut, { run_report:, causes:, result:, timing: }) if cut

            build_normal_response(result, stdout, stderr, { run_report:, causes:, timing:, elapsed_ms:, raw_combined: })
          end

          def failure_causes(output)
            return unless Utilities.suite_run_command?(@command)

            @ctx.finished_failure_causes(output, { command: @command, cwd: @state[:cwd] })
          end

          def read_report(report_path)
            return nil if report_path.nil?

            TaskStateHelpers.read_playwright_run_report(@ctx.backend, report_path, @ctx.method(:sanitize_output))
          end

          def sanitize_streams(result)
            out_trunc = Utilities.truncate_middle(result[:stdout], UtilitiesConstants::MAX_OUTPUT_SIZE)
            stdout = if Utilities.read_only_inspection?(@command)
                       @ctx.sanitize_file_content(out_trunc, 'printed.ts')
                     else
                       @ctx.sanitize_output(out_trunc)
                     end
            stderr = @ctx.sanitize_output(Utilities.truncate_middle(result[:stderr], UtilitiesConstants::MAX_OUTPUT_SIZE))
            [stdout, stderr]
          end

          def detect_cut(result, stdout, stderr, elapsed_ms, ctx)
            Part2Bridge.call_part2(:Analysis, :CutRun, :command_cut_run,
                                   @command, { exitCode: result[:exitCode], stdout:, stderr: },
                                   elapsed_ms, ctx[:timing][:budget_s], ctx[:raw_combined]) { nil }
          end

          # Interprets an interrupted command and formats the cut result.
          module CutResponse
            private

            def build_cut_response(stdout, stderr, cut, meta)
              inline = meta[:timing][:inline]
              probe = detect_cut_browser_probe(inline)
              cut[:browserProbe] = probe[:variable] if probe
              res = { stdout:, stderr:, status: ExecHelpers.cut_at_budget_status,
                      exitCode: cut[:exitCode], cutRun: cut,
                      error: format_cut_error(cut, inline, probe) }
              attach_output_details(res, meta[:result], meta[:run_report])
              res[:note] = meta[:causes] unless meta[:causes].nil?
              res
            end

            def detect_cut_browser_probe(inline)
              return nil unless inline.nil? && !ServerCommand.starts_server_program?(@command) &&
                                !Utilities.suite_run_command?(@command)

              ServerCommand.foreground_browser_probe(@command) { |p| Backends::BackendAdapter.read_file(@ctx.backend, p) }
            end

            def format_cut_error(cut, inline, probe)
              lead = Part2Bridge.call_part2(:Analysis, :CutRun, :cut_run_sentence, cut) { '' }
              sleep_p = @state[:sleep_note] ? "#{@state[:sleep_note]} " : ''
              budget_p = @state[:budget_note] ? "#{@state[:budget_note]} " : ''
              "#{sleep_p}#{budget_p}#{lead} #{tool_budget_clause(cut)}#{cut_advice(cut, inline, probe)}"
            end

            def tool_budget_clause(cut)
              return '' unless cut[:stoppedBy] == 'tool-budget'

              if /\|\s*(?:tail|head)\b/.match?(@command)
                extra = ' — and a pipe through tail/head holds everything back until the command ends, so it ' \
                        'printed nothing: run it without the pipe (use a line reporter and let the output stream)'
              end
              "The output above is everything it printed until then#{extra}. "
            end

            def cut_advice(cut, inline, probe)
              return InlineScript.inline_script_runaway_sentence(inline, cut[:seconds]) unless inline.nil?
              return ServerCommand::SERVER_OVER_BUDGET_ADVICE if ServerCommand.starts_server_program?(@command)
              return browser_probe_advice(probe) unless probe.nil?

              Utilities.suite_run_command?(@command) ? ExecHelpers::SUITE_OVER_BUDGET_ADVICE : ExecHelpers::SPLIT_WORK_ADVICE
            end

            def browser_probe_advice(probe)
              Part2Bridge.call_part2(:Analysis, :BrowserProbe, :browser_probe_over_budget_advice, probe) do
                ExecHelpers::SPLIT_WORK_ADVICE
              end
            end
          end

          include CutResponse

          # Formats and annotates the final foreground command output.
          module CompletedResult
            private

            def build_normal_response(result, stdout, stderr, meta)
              exit_note = Part2Bridge.call_part2(:Analysis, :PipelineExitNote, :pipeline_exit_code_note,
                                                 @command, result[:exitCode], meta[:raw_combined]) { nil }
              res = { stdout:, stderr:, exitCode: result[:exitCode] }
              res[:exitCodeNote] = exit_note unless exit_note.nil?
              attach_normal_extras(res, result, meta)
            end

            def attach_normal_extras(res, result, meta)
              slice = @state[:peeked_task]&.[](:slice).to_s
              res[:outputSoFar] = @ctx.sanitize_output(slice) unless slice.strip.empty?
              res.merge!(ExecHelpers.suite_budget_field(@state[:budget]))
              notes = finished_notes(meta)
              res.merge!(@ctx.finished_notes(notes, meta[:causes]))
              attach_output_details(res, result, meta[:run_report])
            end

            def finished_notes(meta)
              [@state[:sleep_note], ceiling_note(meta[:timing], meta[:elapsed_ms]),
               *@state.values_at(:traced_change, :request_scope_note, :budget_note), meta[:causes]]
            end

            def attach_output_details(res, result, report)
              res[:runReport] = report unless report.nil?
              res[:stdoutTruncated] = true if result[:stdout].length > UtilitiesConstants::MAX_OUTPUT_SIZE
              res
            end

            def ceiling_note(timing, elapsed_ms)
              eff = timing[:effective_budget_ms]
              return nil unless timing[:wants_more] && timing[:budget_s].positive? && eff &&
                                elapsed_ms >= eff * ExecHelpers::CEILING_NOTE_MIN_USED

              "You asked for #{(timing[:req_ms] / 1000.0).round}s; this tool's ceiling is #{timing[:budget_s]}s. " \
                'Split the work into smaller commands (one test file, one build step) rather than ' \
                're-running the same long one.'
            end
          end

          include CompletedResult
        end

        # Orchestrates preflight checks, rewrites, sleep peeks, and foreground/background dispatch for `exec_command`.
        class ExecCommandRunner
          def initialize(ctx, input)
            @ctx = ctx
            @input = input
            @raw_command = Support.lookup(input, :command)
            raw_cwd = Support.lookup(input, :cwd)
            @cwd = raw_cwd ? ctx.resolve_exec_cwd(raw_cwd, @raw_command) : ctx.root
          end

          def execute
            preflight = check_preflight
            return preflight if preflight

            state = prepare_execution_state
            return state[:early_return] if state[:early_return]
            return BackgroundLaunchRunner.new(@ctx, state).execute if state[:explicit_bg] || state[:over_ceiling]

            ForegroundExecRunner.new(@ctx, state).execute
          end

          private

          def check_preflight
            if !@raw_command.is_a?(String) || @raw_command.strip.empty?
              return { error: InputNormalizer.missing_param_error(Schemas::TOOL_SCHEMAS[:exec_command], @input,
                                                                  [:command]) }
            end
            blocked = check_blocks
            return { error: blocked } if blocked

            check_foreground_hangers unless Support.lookup(@input, :run_in_background) == true
          end

          def check_blocks
            if @ctx.block_dangerous_commands?
              res = Utilities.check_blocked_command(@raw_command)
              return res if res
            end
            @ctx.block_command&.call(@raw_command, @cwd)
          end

          def check_foreground_hangers
            reader = ->(path) { Backends::BackendAdapter.read_file(@ctx.backend, path) }
            ceiling_s = [1, ((@ctx.command_budget_ms || 290_000) / 1000.0).round].max
            server = ServerCommand.foreground_server_command(@raw_command, reader)
            return { error: ServerCommand.server_command_refusal(server, ceiling_s) } if server

            probe = ServerCommand.foreground_browser_probe(@raw_command, reader)
            return nil unless probe

            refusal = Part2Bridge.call_part2(:Analysis, :BrowserProbe, :browser_probe_refusal,
                                             probe, ceiling_s, /\|\s*(?:tail|head)\b/.match?(@raw_command)) { nil }
            refusal ? { error: refusal } : nil
          end

          def prepare_execution_state
            excluded = @ctx.excluded_test_titles ? Array(@ctx.excluded_test_titles.call) : []
            traced, req_scope = apply_trace_and_scope(excluded)
            command, peeked_task, early = apply_sleep_peek(req_scope[:command])
            return { early_return: early } if early

            command, budget_note, budget = ExecHelpers.apply_suite_budget(@ctx, command, @cwd)
            build_state(command, excluded, { traced:, req_scope:, peeked_task:, budget_note:, budget: })
          end

          # Prepares trace, test selection, and sleep-peek metadata for either runner.
          module CommandPreparation
            private

            def apply_trace_and_scope(excluded)
              traced = trace_command(excluded)
              req_scope = Part2Bridge.call_part2(
                :Analysis, :RequestTestExclusions, :request_scoped_command,
                traced[:command], excluded, UtilitiesRedaction.method(:shell_quote)
              ) { { command: traced[:command], note: nil } }
              [traced, req_scope]
            end

            def trace_command(excluded)
              reader = ->(path) { Backends::BackendAdapter.read_file(@ctx.backend, path) }
              dir_reader = ->(path) { Backends::BackendAdapter.read_dir(@ctx.backend, path) }
              Part2Bridge.call_part2(
                :Playwright, :TraceArtifacts, :diagnosis_trace_command,
                { command: @raw_command, cwd: @cwd, readFile: reader, read_file: reader,
                  readDir: dir_reader, read_dir: dir_reader,
                  approvedExclusions: excluded, approved_exclusions: excluded }
              ) { { command: @raw_command, change: nil } }
            end

            def apply_sleep_peek(command)
              peek = SleepPeek.leading_sleep_peek(command)
              return [command, nil, nil] unless peek

              task = peek_task(command, peek[:seconds])
              return [command, nil, nil] unless task

              rest = peek[:rest]
              return [rest, task, nil] unless rest.empty?

              res = { status: 'task_state', note: task[:note] }
              res[:outputSoFar] = @ctx.sanitize_output(task[:slice]) unless task[:slice].strip.empty?
              [rest, task, res]
            end

            def peek_task(command, seconds)
              TaskProgressHelpers.background_task_state(@ctx.backend, command, seconds, @ctx.wait_ceiling_ms)
            end

            def build_state(command, excluded, parts)
              { input: @input, cwd: @cwd, command:, excluded:,
                explicit_bg: Support.lookup(@input, :run_in_background) == true,
                **rewrite_metadata(parts), **budget_metadata(command) }
            end

            def rewrite_metadata(parts)
              {
                traced_change: parts[:traced][:change], request_scope_note: parts[:req_scope][:note],
                peeked_task: parts[:peeked_task], sleep_note: parts[:peeked_task]&.[](:note),
                budget_note: parts[:budget_note], budget: parts[:budget]
              }
            end

            def budget_metadata(command)
              budget = @ctx.command_budget_ms
              ceiling_s = budget ? [1, (budget / 1000.0).round].max : 0
              declared_s = budget ? Utilities.declared_budget_seconds(command, Support.lookup(@input, :timeout)) : 0
              { ceiling_seconds: ceiling_s, declared_seconds: declared_s,
                over_ceiling: ExecHelpers.over_ceiling?(@ctx, command, declared_s, ceiling_s) }
            end
          end

          include CommandPreparation
        end

        # Entrypoint for `exec_command`.
        module ExecTool
          class << self
            def exec_command(ctx, input)
              ExecCommandRunner.new(ctx, input).execute
            end
          end
        end
      end
    end
  end
end
