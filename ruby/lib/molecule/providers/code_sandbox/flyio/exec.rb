# frozen_string_literal: true

require 'base64'
require 'securerandom'
require_relative 'types'
require_relative 'utilities'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Command execution on a Fly Machine (direct <= 55s or detached-and-polled past Fly's 60s cap).
        module Exec
          FLY_EXEC_MAX_TIMEOUT_SECONDS = 60
          DIRECT_EXEC_BUDGET_SECONDS = 55
          CONTROL_EXEC_TIMEOUT_SECONDS = 30
          POLL_INTERVAL_MS = 2000
          LAUNCH_WAIT_SECONDS = 20
          LAUNCH_DONE_MARKER = 'mol-exec-done'
          DEFAULT_TIMEOUT_MS = 600_000
          MAX_CAPTURED_OUTPUT_BYTES = 5 * 1024 * 1024
          COLLECT_CHUNK_BYTES = 128 * 1024
          MIN_COLLECT_CHUNK_BYTES = 16 * 1024
          COLLECT_ATTEMPTS = 4
          SCRIPT_SPILL_CHUNK_BASE64 = 12_000
          FLY_EXEC_MAX_ARG_BYTES = 15_000
          FLY_EXEC_REJECTION = 'Rejection(['
          WORK_DIR = '/tmp/.mol-exec'
          INDETERMINATE_EXIT_CODE = -1

          # Length-checked chunked reader for detached command output spools.
          class SpoolCollector
            def initialize(raw_exec, logger: nil)
              @raw_exec = raw_exec
              @logger = logger
            end

            def collect_pair(paths, sizes)
              resolved = sizes || read_spool_sizes(paths[:out], paths[:err])
              out_size = [resolved[:stdout], MAX_CAPTURED_OUTPUT_BYTES].min
              err_size = [resolved[:stderr], MAX_CAPTURED_OUTPUT_BYTES].min
              [collect_spool(paths[:out], out_size), collect_spool(paths[:err], err_size)]
            end

            private

            def read_spool_sizes(out_path, err_path)
              cmd = "stat -c %s #{out_path} 2>/dev/null || echo 0; stat -c %s #{err_path} 2>/dev/null || echo 0"
              sizes = Exec.to_exec_result(@raw_exec.call(['sh', '-c', cmd], CONTROL_EXEC_TIMEOUT_SECONDS))
              raise_spool_inspect_error!(sizes) unless sizes[:exitCode].zero?

              lines = sizes[:stdout].strip.split("\n").map { |v| v.strip.to_i }
              { stdout: lines[0] || 0, stderr: lines[1] || 0 }
            end

            def raise_spool_inspect_error!(sizes)
              err = sizes[:stderr].empty? ? sizes[:stdout] : sizes[:stderr]
              raise "Failed to inspect the detached command's output files: #{err}"
            end

            def collect_spool(path, size)
              parts = +''.b
              chunk_bytes = COLLECT_CHUNK_BYTES
              offset = 0
              while offset < size
                received, chunk_bytes = read_spool_chunk(path, offset, size - offset, chunk_bytes)
                parts << received
                offset += received.bytesize
              end
              parts.force_encoding('UTF-8')
            end

            def read_spool_chunk(path, offset, remaining, chunk_bytes)
              last_want = 0
              last_got = 0
              (1..COLLECT_ATTEMPTS).each do |attempt|
                last_want = [chunk_bytes, remaining].min
                decoded = fetch_spool_slice(path, offset, last_want)
                last_got = decoded.bytesize
                return [decoded, chunk_bytes] if last_got == last_want

                chunk_bytes = shrink_chunk(path, offset, last_want, last_got, attempt)
              end
              raise_short_spool!(path, offset, last_got, last_want, chunk_bytes)
            end

            def fetch_spool_slice(path, offset, want)
              cmd = "tail -c +#{offset + 1} #{path} 2>/dev/null | head -c #{want} | base64 -w0"
              read = Exec.to_exec_result(@raw_exec.call(['sh', '-c', cmd], CONTROL_EXEC_TIMEOUT_SECONDS))
              unless read[:exitCode].zero?
                err = read[:stderr].empty? ? read[:stdout] : read[:stderr]
                raise "Failed to read the detached command's output back: #{err}"
              end

              Base64.decode64(read[:stdout].strip)
            end

            def shrink_chunk(path, offset, want, received, attempt)
              next_size = [MIN_COLLECT_CHUNK_BYTES, want / 2].max
              Support.log(@logger, :warn, 'Fly returned a short output read; retrying in a smaller chunk',
                          { path:, offset:, want:, received:, nextChunkBytes: next_size, attempt: })
              next_size
            end

            def raise_short_spool!(path, offset, received, want, chunk_bytes)
              raise "The detached command's output could not be collected: the Fly exec transport " \
                    "returned #{received} of #{want} bytes at offset #{offset} of #{path}, over " \
                    "#{COLLECT_ATTEMPTS} reads with the chunk shrunk to #{chunk_bytes} bytes. " \
                    'The command itself finished; this is an output-collection (transport) failure — run it again.'
            end
          end

          # Drives a detached Fly command past the 60s exec ceiling with polling and chunked collection.
          class DetachedRunner
            def initialize(raw_exec, sleeper: nil, now: nil, logger: nil)
              @raw_exec = raw_exec
              @sleeper = sleeper
              @now = now
              @logger = logger
              @collector = SpoolCollector.new(raw_exec, logger:)
            end

            def run(script, budget_ms)
              paths = build_paths(Exec.new_run_id)
              Exec.write_script_chunked(@raw_exec, paths[:script], script)
              deadline = Support.now_ms(@now) + budget_ms
              exit_str, sizes = launch_and_poll(paths, deadline)
              stdout, stderr = @collector.collect_pair(paths, sizes)
              finalize_result(paths, exit_str, stdout, stderr, budget_ms)
            end

            private

            def build_paths(run_id)
              base = "#{WORK_DIR}/#{run_id}"
              { id: run_id, script: "#{base}.sh", out: "#{base}.out", err: "#{base}.err", rc: "#{base}.rc" }
            end

            def launcher_script(paths)
              steps = LAUNCH_WAIT_SECONDS * 5
              [
                "nohup sh -c 'sh #{paths[:script]} > #{paths[:out]} 2> #{paths[:err]}; " \
                "printf %s \"$?\" > #{paths[:rc]}' > /dev/null 2>&1 < /dev/null &",
                "printf %s #{paths[:id]}",
                "i=0; while [ ! -s #{paths[:rc]} ] && [ \"$i\" -lt #{steps} ]; do sleep 0.2; i=$((i+1)); done",
                "if [ -s #{paths[:rc]} ]; then printf '\\n#{LAUNCH_DONE_MARKER} %s %s %s\\n' " \
                "\"$(cat #{paths[:rc]})\" \"$(stat -c %s #{paths[:out]} 2>/dev/null || echo 0)\" " \
                "\"$(stat -c %s #{paths[:err]} 2>/dev/null || echo 0)\"; fi"
              ].join("\n")
            end

            def launch_and_poll(paths, deadline)
              launch = Exec.to_exec_result(@raw_exec.call(['sh', '-c', launcher_script(paths)],
                                                          CONTROL_EXEC_TIMEOUT_SECONDS))
              raise_launch_failed!(launch) unless launch[:exitCode].zero?

              exit_str, sizes = parse_launch_done(launch[:stdout])
              exit_str ||= poll_for_rc(paths[:rc], deadline)
              [exit_str, sizes]
            end

            def raise_launch_failed!(launch)
              err = launch[:stderr].empty? ? launch[:stdout] : launch[:stderr]
              raise Support.translate('codeSandbox.flyio.error.launchFailed', { error: err },
                                      default: 'Failed to launch detached command on Fly Machine: {{error}}')
            end

            def parse_launch_done(stdout)
              match = /^#{LAUNCH_DONE_MARKER} (\S+) (\d+) (\d+)$/.match(stdout)
              return [nil, nil] unless match

              [match[1], { stdout: match[2].to_i, stderr: match[3].to_i }]
            end

            def poll_for_rc(rc_path, deadline)
              while Support.now_ms(@now) < deadline
                Support.sleep_ms(POLL_INTERVAL_MS, @sleeper)
                poll = Exec.to_exec_result(@raw_exec.call(['sh', '-c', "cat #{rc_path} 2>/dev/null"],
                                                          CONTROL_EXEC_TIMEOUT_SECONDS))
                value = poll[:stdout].strip
                return value unless value.empty?
              end
              nil
            end

            def finalize_result(paths, exit_str, stdout, stderr, budget_ms)
              if exit_str.nil?
                Support.log(@logger, :warn, 'Fly detached command exceeded its budget and is still running',
                            { runId: paths[:id], budgetMs: budget_ms })
                return { stdout:, stderr:, exitCode: INDETERMINATE_EXIT_CODE }
              end

              cleanup_scratch(paths[:id])
              { stdout:, stderr:, exitCode: parse_exit_code(exit_str) }
            end

            def parse_exit_code(exit_str)
              /\A-?\d+\z/.match?(exit_str.strip) ? exit_str.strip.to_i : INDETERMINATE_EXIT_CODE
            end

            def cleanup_scratch(run_id)
              @raw_exec.call(['sh', '-c', "rm -f #{WORK_DIR}/#{run_id}.*"], CONTROL_EXEC_TIMEOUT_SECONDS)
            rescue StandardError => e
              Support.log(@logger, :debug, 'Failed to clean up Fly detached command scratch files',
                          { runId: run_id, error: e })
            end
          end

          module_function

          def to_exec_result(response)
            resp = response.is_a?(Hash) ? response : {}
            stdout = (resp[:stdout] || resp['stdout']).to_s
            stderr = (resp[:stderr] || resp['stderr']).to_s
            if stderr.include?(FLY_EXEC_REJECTION) || stdout.include?(FLY_EXEC_REJECTION)
              return { stdout:, stderr:, exitCode: INDETERMINATE_EXIT_CODE }
            end

            { stdout:, stderr:, exitCode: extract_exit_code(resp) }
          end

          def extract_exit_code(resp)
            code = resp.key?(:exit_code) ? resp[:exit_code] : resp['exit_code']
            return code if code.is_a?(Numeric)

            sig = resp.key?(:exit_signal) ? resp[:exit_signal] : resp['exit_signal']
            return 128 + sig if sig.is_a?(Numeric) && sig.positive?

            INDETERMINATE_EXIT_CODE
          end

          def build_script(command, opts, default_cwd)
            cwd = (opts && (opts[:cwd] || opts['cwd'])) || default_cwd
            env = opts && (opts[:env] || opts['env'])
            ["cd #{Utilities.shell_quote(cwd)} || exit 127", *Utilities.render_env_exports(env), command].join("\n")
          end

          def exec_command(raw_exec, command, opts, default_cwd, **hooks)
            budget_ms = (opts && (opts[:timeout] || opts['timeout'])) || DEFAULT_TIMEOUT_MS
            script = build_script(command, opts, default_cwd)
            return exec_direct(raw_exec, script, budget_ms) if budget_ms <= DIRECT_EXEC_BUDGET_SECONDS * 1000

            DetachedRunner.new(raw_exec, sleeper: hooks[:sleeper], now: hooks[:now], logger: hooks[:logger])
                          .run(script, budget_ms)
          end

          def exec_direct(raw_exec, script, budget_ms)
            seconds = (budget_ms.to_f / 1000.0).ceil.clamp(1, FLY_EXEC_MAX_TIMEOUT_SECONDS)
            if script.bytesize > FLY_EXEC_MAX_ARG_BYTES
              path = "#{WORK_DIR}/direct-#{new_run_id}.sh"
              write_script_chunked(raw_exec, path, script)
              return to_exec_result(raw_exec.call(['sh', '-c', "sh #{path}; ec=$?; rm -f #{path}; exit $ec"], seconds))
            end

            to_exec_result(raw_exec.call(['sh', '-c', script], seconds))
          end

          def new_run_id = SecureRandom.hex(8)

          def write_script_chunked(raw_exec, path, script)
            base64 = Base64.strict_encode64(script.encode('UTF-8'))
            offset = 0
            loop do
              write_one_chunk(raw_exec, path, base64[offset, SCRIPT_SPILL_CHUNK_BASE64].to_s, offset.zero?)
              offset += SCRIPT_SPILL_CHUNK_BASE64
              break if offset >= base64.length
            end
          end

          def write_one_chunk(raw_exec, path, chunk, first)
            op = first ? '>' : '>>'
            write = "printf %s #{Utilities.shell_quote(chunk)} | base64 -d #{op} #{path}"
            cmd = first ? "mkdir -p #{WORK_DIR} && #{write}" : write
            written = to_exec_result(raw_exec.call(['sh', '-c', cmd], CONTROL_EXEC_TIMEOUT_SECONDS))
            return if written[:exitCode].zero?

            err = written[:stderr].empty? ? written[:stdout] : written[:stderr]
            label = first ? 'create the Fly exec work dir or stage the script' : 'stage a Fly exec script chunk'
            raise "Failed to #{label}: #{err}"
          end
        end
      end
    end
  end
end
