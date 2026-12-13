# frozen_string_literal: true

require_relative '../backends/local'
require_relative '../core/edit_excerpt'
require_relative '../core/input_normalizer'
require_relative '../core/line_diff'
require_relative '../core/part2_bridge'
require_relative '../core/utilities'
require_relative 'package_guards'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Symlink confinement checker with starting-sandbox retry backoff.
        module SymlinkGuardRunner
          class << self
            def check(ctx, path, probe = nil)
              return nil unless ctx.symlink_guards?

              1.step do |attempt|
                outcome, err = attempt_check(ctx, path, probe)
                return outcome unless err

                wait_ms = next_backoff_ms(err, attempt)
                return format_failure(err) if wait_ms.nil?

                sleep(wait_ms / 1000.0)
              end
            end

            private

            def attempt_check(ctx, path, probe)
              started = (Time.now.to_f * 1000).to_i
              res = run_probe(ctx, path, probe)
              real_path = Support.lookup(res, :stdout).to_s.strip
              [outside_root_error(real_path, ctx.root), nil]
            rescue StandardError => e
              [nil, failure_info(e, started)]
            end

            def failure_info(error, started)
              { error:, name: error.class.name, message: error.message,
                elapsed_ms: (Time.now.to_f * 1000).to_i - started }
            end

            def run_probe(ctx, path, probe)
              return probe.call if probe

              q = UtilitiesRedaction.shell_quote(path)
              Backends::BackendAdapter.run(ctx.backend, "readlink -f #{q} 2>/dev/null || echo #{q}", { timeout: 5000 })
            end

            def outside_root_error(real_path, root)
              prefix = root == '/' ? '/' : "#{root}/"
              return if real_path.empty? || real_path == root || real_path.start_with?(prefix)

              PackageGuards::OUTSIDE_WORKSPACE_ERROR
            end

            def next_backoff_ms(last_err, attempts)
              if PackageGuards.sandbox_still_starting?(last_err)
                PackageGuards::SANDBOX_STARTING_BACKOFF_MS[attempts - 1]
              elsif attempts == 1
                300
              end
            end

            def format_failure(err)
              return timeout_message if err[:name] == 'TimeoutError' || err[:elapsed_ms].to_i >= 4900
              return starting_message if PackageGuards.sandbox_still_starting?(err)

              "Unable to verify path safety: the sandbox's command channel failed " \
                "(#{err[:name]}: #{err[:message].to_s[0, 160]}), so the path was refused to stay safe. " \
                'Retry the call; if every file tool fails this way, the sandbox needs a restart.'
            end

            def timeout_message
              'Unable to verify path safety: the sandbox did not answer the check within 5 s (it may be ' \
                'restarting or out of memory), so the path was refused to stay safe. Retry in a moment; if ' \
                'every file tool fails this way, the sandbox needs a restart.'
            end

            def starting_message
              'Unable to verify path safety: the sandbox is still starting (its command channel is not ' \
                'attached yet), so the path was refused to stay safe. Retry in a few seconds — a freshly ' \
                'created sandbox can take a moment to attach.'
            end
          end
        end

        # Binary detection, empty-read verification, and post-write syntax/diff helpers.
        module FileCheckHelpers
          BINARY_FILE_EXTENSIONS = Set.new(%w[
                                             avif gif gz ico jpeg jpg otf pdf png tgz ttf wasm webp woff woff2 zip
                                           ]).freeze
          BINARY_SAMPLE_CHARS = 512
          BINARY_MIN_REPLACEMENTS = 8
          BINARY_REPLACEMENT_DENSITY = 0.05

          class << self
            def binary_file_kind(path, content)
              ext = File.extname(path).delete_prefix('.').downcase
              return ext if BINARY_FILE_EXTENSIONS.include?(ext)

              sample = content[0, BINARY_SAMPLE_CHARS].to_s
              return 'binary data' if sample.include?("\u0000")

              replacements = sample.count("\uFFFD")
              density = sample.empty? ? 0.0 : replacements.to_f / sample.length
              replacements >= BINARY_MIN_REPLACEMENTS && density >= BINARY_REPLACEMENT_DENSITY ? 'binary data' : nil
            end

            def probe_file_size(backend, path)
              res = Backends::BackendAdapter.run(backend, "wc -c < #{UtilitiesRedaction.shell_quote(path)}",
                                                 { timeout: 10_000 })
              return nil unless res[:exitCode].zero?

              match = /(\d+)\s*\z/.match(res[:stdout])
              match ? match[1].to_i : nil
            rescue StandardError
              nil
            end

            def classify_empty_read(backend, path, tool)
              bytes = probe_file_size(backend, path)
              return empty_file_verdict(path) if bytes&.zero?
              return unverified_empty_error(path, tool) if bytes.nil?

              retry_non_empty_read(backend, path, tool, bytes)
            end

            def compute_diff(old_content, new_content)
              if old_content.nil?
                return { type: 'created', linesAdded: EditExcerpt.count_lines(new_content),
                         linesRemoved: 0 }
              end
              return { type: 'unchanged', linesAdded: 0, linesRemoved: 0 } if old_content == new_content

              counts = LineDiff.diff_line_count(old_content.split("\n", -1), new_content.split("\n", -1))
              { type: 'modified', linesAdded: counts[:added], linesRemoved: counts[:removed] }
            end

            def syntax_error_after_write(backend, path, checked = nil)
              command = Utilities.parse_check_command(path)
              return {} unless command

              result = checked || run_parse_check(backend, path, command)
              format_syntax_result(path, result)
            end

            private

            def empty_file_verdict(path)
              { content: '',
                note: "#{path} exists and is EMPTY (0 bytes) — that is the file's real content, not a failed read." }
            end

            def unverified_empty_error(path, tool)
              { error: "#{tool} obtained NO CONTENT for #{path}, and could not confirm the file's size " \
                       "(the `wc -c #{path}` probe failed), so this may be a FAILED read rather than an " \
                       "empty file. Do NOT write or edit #{path} from memory or from the plan — that would " \
                       "overwrite a file you have never seen. Call read_file again, or run `cat #{path}` " \
                       'with exec_command, and only proceed once you actually have its contents.' }
            end

            def retry_non_empty_read(backend, path, tool, bytes)
              retry_text = safe_read_retry(backend, path)
              if retry_text.is_a?(String) && !retry_text.empty?
                note = "The first read of #{path} returned nothing; this content came from an immediate retry."
                return { content: retry_text, note: }
              end

              { error: "#{tool} obtained NO CONTENT for #{path}, but the file is #{bytes} bytes on disk — the " \
                       'read FAILED, this is not an empty file (a retry returned nothing either). Do NOT write ' \
                       "or edit #{path} from memory or from the plan — that would overwrite a file you have " \
                       "never seen. Call read_file again, or run `cat #{path}` with exec_command, and only " \
                       'proceed once you actually have its contents.' }
            end

            def safe_read_retry(backend, path)
              Backends::BackendAdapter.read_file(backend, path)
            rescue StandardError
              nil
            end

            def run_parse_check(backend, path, command)
              idx = path.rindex('/')
              cwd = idx&.positive? ? path[0...idx] : '/'
              Backends::BackendAdapter.run(backend, command, { cwd:, timeout: 15_000 })
            rescue StandardError
              nil
            end

            def format_syntax_result(path, result)
              problem = result ? Utilities.parse_check_problem(result) : nil
              jsx_hint = jsx_in_ts_hint(path, problem)
              sibling = result ? Utilities.same_module_note(path, result[:stdout]) : nil
              out = {}
              if problem
                out[:syntaxError] = 'The file no longer parses after this change — fix it before anything else, ' \
                                    "every build and test fails until it does:\n#{problem}#{jsx_hint}"
              end
              out[:sameModuleNote] = sibling if sibling
              out
            end

            def jsx_in_ts_hint(path, problem)
              return '' unless problem && path.end_with?('.ts') && /Expected ">" but found|JSX/i.match?(problem)

              "\nThis looks like JSX in a `.ts` file: JSX only parses in a `.tsx` file — " \
                'rename it (and its imports keep the `.js` extension).'
            end
          end
        end

        # Shared tool-build runtime context carrying backend, guards, callbacks, and read/write helpers.
        class ToolContext
          OVER_CEILING_GRACE_MS = 45_000

          attr_reader :backend, :config, :root, :wait_ceiling_ms, :windowed_reads, :whole_returned

          def initialize(backend, config = {})
            @backend = backend
            @config = config.is_a?(Hash) ? config : {}
            @root = Support.posix_resolve(Backends::BackendAdapter.project_root(backend))
            @wait_ceiling_ms = compute_wait_ceiling_ms
            @excluded_dirs = compute_excluded_dirs
            @windowed_reads = Set.new
            @whole_returned = {}
            warn_unguarded_host_fs
          end

          # Configuration accessors and workspace path resolution.
          module Configuration
            def path_guards? = Support.fetch_bool_opt(@config, :path_guards, :pathGuards, true)
            def symlink_guards? = Support.fetch_bool_opt(@config, :symlink_guards, :symlinkGuards, false)
            def redact_secrets? = Support.fetch_bool_opt(@config, :redact_secrets, :redactSecrets, true)

            def block_dangerous_commands?
              Support.fetch_bool_opt(@config, :block_dangerous_commands, :blockDangerousCommands, false)
            end

            def block_command = Support.fetch_opt(@config, :block_command, :blockCommand)
            def exec_timeout_ms = Support.fetch_opt(@config, :exec_timeout_ms, :execTimeoutMs, 120_000)
            def command_budget_ms = Support.fetch_opt(@config, :command_budget_ms, :commandBudgetMs)

            def over_ceiling_grace_ms
              Support.fetch_opt(@config, :over_ceiling_grace_ms, :overCeilingGraceMs, OVER_CEILING_GRACE_MS)
            end

            def outline_large_html = Support.fetch_opt(@config, :outline_large_html, :outlineLargeHtml)
            def excluded_test_titles = Support.fetch_opt(@config, :excluded_test_titles, :excludedTestTitles)
            def required_suite_env = Support.fetch_opt(@config, :required_suite_env, :requiredSuiteEnv)
            def suite_budget = Support.fetch_opt(@config, :suite_budget, :suiteBudget)
            def suite_run_ms = Support.fetch_opt(@config, :suite_run_ms, :suiteRunMs)
            def on_after_write = Support.fetch_opt(@config, :on_after_write, :onAfterWrite)

            def prepare_background_script
              Support.fetch_opt(@config, :prepare_background_script, :prepareBackgroundScript)
            end

            def on_file_diff = Support.fetch_opt(@config, :on_file_diff, :onFileDiff)
            def on_file_change = Support.fetch_opt(@config, :on_file_change, :onFileChange)

            def yield_on_first_failure_for
              Support.fetch_opt(@config, :yield_on_first_failure_for, :yieldOnFirstFailureFor)
            end

            def excludes_for(path)
              %r{(?:\A|/)node_modules(?:/|\z)}.match?(path) ? @excluded_dirs.reject { |d| d == 'dist' } : @excluded_dirs
            end

            def grep_exclude_args(path)
              excludes_for(path).map { |dir| "--exclude-dir=#{UtilitiesRedaction.shell_quote(dir)}" }.join(' ')
            end

            def find_prune_args(path)
              dirs = excludes_for(path)
              return '' if dirs.empty?

              names = dirs.map { |dir| "-name #{UtilitiesRedaction.shell_quote(dir)}" }.join(' -o ')
              "-mindepth 1 \\( -type d \\( #{names} \\) -prune \\) -o"
            end

            def resolve(path, use = :file)
              if path_guards? && path.is_a?(String) && UtilitiesPaths.outside_root?(path, @root)
                raise ToolInputError, outside_root_message(path, use)
              end

              path_guards? ? UtilitiesPaths.resolve_path(path, @root) : path
            end

            def resolve_exec_cwd(requested, command)
              if path_guards? && requested.is_a?(String) && UtilitiesPaths.outside_root?(requested, @root) &&
                 command.is_a?(String) && UtilitiesPaths.command_starts_with_cd_into?(command, requested, @root)
                return @root
              end

              resolve(requested, :cwd)
            end

            def resolve_write(path)
              resolved = resolve(path)
              probe = PackageGuards.shell_installed_package_probe do |cmd|
                Backends::BackendAdapter.run(@backend, cmd, { timeout: 8000 })
              end
              refusal = PackageGuards.installed_package_write_refusal(resolved, probe)
              raise ToolInputError, refusal if refusal

              resolved
            end

            def check_symlink(path, probe = nil) = SymlinkGuardRunner.check(self, path, probe)
          end

          include Configuration

          # File reads, write coordination, and result shaping for this workspace.
          module FileOperations
            def read_before_write(path)
              return { error: check_symlink(path) } unless Backends::BackendAdapter.supports?(
                @backend, :read_file_for_update, :readFileForUpdate
              )

              batched_read_before_write(path)
            end

            def replace_in_one_call(path, content, mask_allowed)
              return nil if on_after_write || !Backends::BackendAdapter.supports?(
                @backend, :replace_file_and_check, :replaceFileAndCheck
              )
              return nil if redact_secrets? && !mask_allowed && !UtilitiesRedaction.added_redaction_mask(content,
                                                                                                         '').nil?

              invoke_replace_one_call(path, content)
            end

            def write_and_check(path, content)
              command = Utilities.parse_check_command(path)
              if !on_after_write && command &&
                 Backends::BackendAdapter.supports?(@backend, :write_file_and_check, :writeFileAndCheck)
                res = Backends::BackendAdapter.invoke(@backend, :write_file_and_check, :writeFileAndCheck,
                                                      path, content, command)
                return res unless res.nil?
              end
              Backends::BackendAdapter.write_file(@backend, path, content)
              nil
            end

            def sanitize_output(str)
              result = UtilitiesRedaction.strip_control_chars(str.to_s)
              redact_secrets? ? UtilitiesRedaction.redact_secrets(result) : result
            end

            def sanitize_file_content(str, path)
              result = UtilitiesRedaction.strip_control_chars(str.to_s)
              return result unless redact_secrets?

              if UtilitiesRedaction.env_file_path?(path)
                UtilitiesRedaction.redact_secrets(result)
              else
                UtilitiesRedaction.redact_secrets_in_code(result)
              end
            end

            def finished_failure_causes(output, run = nil)
              excluded = excluded_test_titles ? Array(excluded_test_titles.call) : []
              note = Utilities.failure_causes_note(output, excluded, run)
              return nil if note.nil?

              env = fetch_required_suite_env(run)
              note = Utilities.failure_causes_note(output, excluded, run.merge(env:)) if run && !env.empty?
              note.nil? ? nil : sanitize_output(note)
            end

            def finished_notes(notes, causes)
              present = notes.compact.reject(&:empty?)
              return {} if present.empty?

              joined = present.join(' ')
              if !causes.nil? && joined.length > UtilitiesConstants::TOOL_RESULT_CHARS
                { note: causes, executionNote: present.reject { |p| p == causes }.join(' ') }
              else
                { note: joined }
              end
            end

            def redaction_mask_error(path, mask)
              "Refused: the new content adds #{mask}, which may be the tool output filter's placeholder " \
                "rather than the original value. Use read_file (#{path} itself, or the source of the value) " \
                'to recover the original. If the application intentionally defines this redaction literal, ' \
                'retry with intentional_redaction_placeholder: true.'
            end

            def syntax_error_after_write(path, checked = nil)
              FileCheckHelpers.syntax_error_after_write(@backend, path, checked)
            end

            def binary_file_kind(path, content) = FileCheckHelpers.binary_file_kind(path, content)
            def probe_file_size(path) = FileCheckHelpers.probe_file_size(@backend, path)
            def classify_empty_read(path, tool) = FileCheckHelpers.classify_empty_read(@backend, path, tool)
            def compute_diff(old_content, new_content) = FileCheckHelpers.compute_diff(old_content, new_content)

            def call_after_write(path)
              on_after_write&.call(path)
            rescue StandardError
              nil
            end
          end

          include FileOperations

          private

          def compute_wait_ceiling_ms
            wait_budget = Support.fetch_opt(@config, :wait_budget_ms, :waitBudgetMs)
            return [5_000, wait_budget].max unless wait_budget.nil?

            [5_000, (command_budget_ms || 290_000) - 10_000].max
          end

          def compute_excluded_dirs
            raw = Support.fetch_opt(@config, :search_excluded_dirs, :searchExcludedDirs)
            list = raw.is_a?(Array) && !raw.empty? ? raw : UtilitiesConstants::DEFAULT_SEARCH_EXCLUDED_DIRS
            list.select { |dir| /\A[A-Za-z0-9._-]+\z/.match?(dir.to_s) }
          end

          def warn_unguarded_host_fs
            return unless Backends::BackendAdapter.host_fs?(@backend) && (!path_guards? || !symlink_guards?)

            off = [path_guards? ? nil : '`pathGuards`', symlink_guards? ? nil : '`symlinkGuards`'].compact.join(' and ')
            warn "[ai-tools] #{off} disabled on a LOCAL-HOST backend (root " \
                 "#{Backends::BackendAdapter.project_root(@backend)}) — model-driven file operations can escape " \
                 'the workspace via `..` paths or symlinks into the host filesystem. Contained agent runs should ' \
                 'use the sandbox backend; host runs should enable both guards.'
          end

          def outside_root_message(path, use)
            if use == :cwd
              "`cwd` must be inside the workspace (#{@root}); #{path} is outside it — " \
                "leave `cwd` unset and start the command with `cd #{path} && `."
            else
              "#{path} is outside the workspace (#{@root}). The file tools only reach files inside it — " \
                "read or list anything else with exec_command (e.g. `cat #{path}` or `ls #{path}`)."
            end
          end

          def batched_read_before_write(path)
            content_box = { set: false, value: nil }
            probe = -> { read_update_probe(path, content_box) }
            return build_before_result(check_symlink(path, probe), content_box) if symlink_guards?

            run_optional_probe(probe)
            build_before_result(nil, content_box)
          end

          def read_update_probe(path, content_box)
            res = Backends::BackendAdapter.invoke(@backend, :read_file_for_update, :readFileForUpdate,
                                                  path, symlink_guards? ? @root : nil)
            if res.is_a?(Hash) && (res.key?(:content) || res.key?('content'))
              content_box[:set] = true
              content_box[:value] = Support.lookup(res, :content)
            end
            { stdout: Support.fetch_opt(res, :real_path, :realPath, '') }
          end

          def run_optional_probe(probe)
            probe.call
          rescue StandardError
            nil
          end

          def build_before_result(error, content_box)
            out = { error: }
            out[:content] = content_box[:value] if content_box[:set]
            out
          end

          def invoke_replace_one_call(path, content)
            Backends::BackendAdapter.invoke(@backend, :replace_file_and_check, :replaceFileAndCheck,
                                            path, content, Utilities.parse_check_command(path),
                                            symlink_guards? ? @root : nil)
          rescue StandardError => e
            return nil if PackageGuards.sandbox_still_starting?(e)

            raise
          end

          def fetch_required_suite_env(run)
            return [] unless run && required_suite_env

            Array(required_suite_env.call(run[:command], run[:cwd]))
          rescue StandardError
            []
          end
        end
      end
    end
  end
end
