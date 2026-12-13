# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'tmpdir'
require_relative '../analysis/suite_overlap/posix_path'
require_relative '../analysis/support'
require_relative 'feedback_process'
require_relative 'feedback_reporter'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Feedback
          # Scratch-directory preparation, CLI assembly, and teardown for SpecRunner.
          module RunnerSetup
            private

            def init_paths_and_state
              @started = now_ms
              @dir = build_scratch_dir
              init_scratch_paths
              @known = parse_known_last_failed
              @timeout = Analysis::Support.fetch_key(@options, :timeoutMs) || 120_000
              @signal = Analysis::Support.fetch_key(@options, :signal)
              init_run_flags
              init_outcome_maps
            end

            def init_scratch_paths
              @report_path = Analysis::SuiteOverlap::PosixPath.join(@dir, 'report.json')
              @reporter_path = Analysis::SuiteOverlap::PosixPath.join(@dir, 'feedback-reporter.cjs')
              @events_path = Analysis::SuiteOverlap::PosixPath.join(@dir, 'failures.jsonl')
              @last_run_path = Analysis::SuiteOverlap::PosixPath.join(@dir, 'last-run.json')
            end

            def init_run_flags
              @done = false
              @cancelling = false
              @yield_reason = nil
              @selected_ids = nil
              @dispatched_at = 0.0
              @poll_thread = nil
            end

            def init_outcome_maps
              @emitted = Set.new
              @native_failures = {}
              @failed_ids = Set.new
              @passed_ids = Set.new
              @test_results = {}
              @serial = []
            end

            def build_scratch_dir
              scratch = Analysis::Support.fetch_key(@options, :scratchRoot)
              unless scratch
                base = backend_attr(:hostFs) ? Dir.tmpdir : '/tmp'
                scratch = Analysis::SuiteOverlap::PosixPath.join(base, 'molecule-playwright-feedback')
              end
              Analysis::SuiteOverlap::PosixPath.join(scratch, SecureRandom.uuid)
            end

            def parse_known_last_failed
              raw = Analysis::Support.fetch_key(@options, :lastFailed)
              raw.nil? ? nil : RecordCodec.last_run_record(raw)
            end

            def prepare_scratch_files
              mkdir_js = "require('node:fs').mkdirSync(#{JSON.generate(@dir)},{recursive:true,mode:0o700})"
              backend_run("node -e #{Analysis::Support.shell_quote(mkdir_js)}", { timeout: 5_000 })
              backend_write(@reporter_path, FeedbackReporter.feedback_reporter_source)
              backend_write(@last_run_path, @known) if @known
              write_supervisor_script
              attach_abort_listener
            end

            def write_supervisor_script
              cfg = {
                command: build_native_command, cwd: Analysis::Support.fetch_key(@spec, :cwd),
                root: backend_attr(:projectRoot), directory: @dir,
                foreground: Analysis::Support.fetch_key(@options, :foreground)
              }
              script_path = Analysis::SuiteOverlap::PosixPath.join(@dir, 'run.cjs')
              backend_write(script_path, FeedbackProcess.feedback_process_source(cfg))
            end

            def build_native_command
              flags = [
                "--reporter=#{Analysis::Support.shell_quote("#{@reporter_path},json")}",
                '--workers=1', '--retries=0', "--global-timeout=#{@timeout}",
                "--output=#{Analysis::Support.shell_quote(Analysis::SuiteOverlap::PosixPath.join(@dir, 'results'))}"
              ]
              flags << '--max-failures=1' if Analysis::Support.fetch_key(@options, :foreground) && !@known
              flags << '--last-failed' if @known
              Analysis::Support.fetch_key(@options, :command).call(flags)
            end
          end

          # Abort handling, cleanup, and backend method adapters for SpecRunner.
          module RunnerBackend
            private

            def attach_abort_listener
              @cancel_handler = -> { trigger_cancel }
              @signal&.add_event_listener('abort', @cancel_handler, { once: true })
              trigger_cancel if aborted?
            end

            def trigger_cancel
              return if @cancelling

              @cancelling = true
              backend_write(Analysis::SuiteOverlap::PosixPath.join(@dir, 'stop'), '')
            rescue StandardError
              nil
            end

            def supervisor_command
              env = "MOL_TEST_INTERNAL=1 PLAYWRIGHT_JSON_OUTPUT_FILE=#{Analysis::Support.shell_quote(@report_path)} " \
                    "PLAYWRIGHT_LAST_RUN_OUTPUT_FILE=#{Analysis::Support.shell_quote(@last_run_path)} " \
                    "MOL_TEST_FEEDBACK_EVENTS=#{Analysis::Support.shell_quote(@events_path)}"
              script = Analysis::Support.shell_quote(Analysis::SuiteOverlap::PosixPath.join(@dir, 'run.cjs'))
              "export #{env}; node #{script}"
            end

            def run_opts
              { cwd: Analysis::Support.fetch_key(@spec, :cwd), timeout: @timeout + 10_000, budgetMs: @timeout + 5_000 }
            end

            def cleanup
              stop_poller
              @signal&.remove_event_listener('abort', @cancel_handler) if @cancel_handler
              rm_js = "require('node:fs').rmSync(#{JSON.generate(@dir)},{recursive:true,force:true})"
              backend_run("node -e #{Analysis::Support.shell_quote(rm_js)}", { timeout: 5_000 })
            rescue StandardError
              nil
            end

            def aborted?
              @signal&.aborted? == true
            end

            def now_ms
              (Time.now.to_f * 1000).round
            end

            def read_optional_file(path)
              backend_read(path)
            rescue StandardError
              nil
            end

            def backend_attr(name)
              return @backend.public_send(name) if @backend.respond_to?(name)

              Analysis::Support.fetch_key(@backend, name)
            end

            def backend_run(cmd, opts)
              return @backend.run(cmd, opts) if @backend.respond_to?(:run)

              Analysis::Support.fetch_key(@backend, :run).call(cmd, opts)
            end

            def backend_read(path)
              return @backend.read_file(path) if @backend.respond_to?(:read_file)
              return @backend.readFile(path) if @backend.respond_to?(:readFile)

              reader = Analysis::Support.fetch_key(@backend, :readFile) ||
                       Analysis::Support.fetch_key(@backend, :read_file)
              reader.call(path)
            end

            def backend_write(path, content)
              return @backend.write_file(path, content) if @backend.respond_to?(:write_file)
              return @backend.writeFile(path, content) if @backend.respond_to?(:writeFile)

              writer = Analysis::Support.fetch_key(@backend, :writeFile) ||
                       Analysis::Support.fetch_key(@backend, :write_file)
              writer.call(path, content)
            end
          end
        end
      end
    end
  end
end
