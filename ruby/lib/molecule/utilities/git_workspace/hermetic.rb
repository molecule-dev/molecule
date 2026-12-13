# frozen_string_literal: true

require 'json'
require 'open3'
require 'pathname'

module Molecule
  module Utilities
    module GitWorkspace
      # Pinned git configuration preventing repo config from blinding archival checks.
      module Hermetic
        NO_HOOKS_PATH = '/dev/null/molecule-archiver-no-hooks'

        HERMETIC_CONFIG = [
          '-c', 'status.showUntrackedFiles=all',
          '-c', 'core.excludesFile=/dev/null',
          '-c', 'core.attributesFile=/dev/null',
          '-c', 'core.fsmonitor=false',
          '-c', "core.hooksPath=#{NO_HOOKS_PATH}",
          '-c', 'core.quotePath=false',
          '-c', 'core.precomposeUnicode=false',
          '-c', 'core.ignorecase=false',
          '-c', 'diff.noprefix=false',
          '-c', 'diff.ignoreSubmodules=none'
        ].freeze

        module_function

        def pin_config(args)
          HERMETIC_CONFIG + args
        end

        def unpin_config(args)
          return args.dup unless pinned?(args)

          args.drop(HERMETIC_CONFIG.length)
        end

        def pinned?(args)
          args.length >= HERMETIC_CONFIG.length &&
            HERMETIC_CONFIG.each_with_index.all? { |val, idx| args[idx] == val }
        end
      end

      # Low-level git command execution and error formatting helpers.
      module Git
        module_function

        def default_exec
          lambda do |args, options = nil|
            cwd = options.is_a?(Hash) ? (options[:cwd] || options['cwd']) : nil
            spawn_opts = cwd ? { chdir: cwd } : {}
            stdout, stderr, status = Open3.capture3('git', *args, **spawn_opts)
            { stdout:, stderr:, exitCode: status.exitstatus || 1 }
          end
        end

        def render_command(args)
          rendered = Hermetic.unpin_config(args).map do |arg|
            /\s/.match?(arg) ? JSON.generate(arg) : arg
          end
          "git #{rendered.join(' ')}"
        end

        def git_error(args, result, cwd = nil)
          where = cwd ? " in #{cwd}" : ''
          detail = single_line_detail(result)
          StandardError.new("#{render_command(args)} failed#{where} (exit #{exit_code(result)}): #{detail}")
        end

        def single_line_detail(result)
          raw = stdout_or_stderr(result)
          lines = raw.split("\n").map(&:strip).reject(&:empty?)
          lines.empty? ? '(no output)' : lines.join(' ')
        end

        def stdout_or_stderr(result)
          err = (result[:stderr] || result['stderr'] || '').strip
          return err unless err.empty?

          out = (result[:stdout] || result['stdout'] || '').strip
          out.empty? ? '(no output)' : out
        end

        def exit_code(result)
          result.key?(:exitCode) ? result[:exitCode] : result['exitCode']
        end

        def stdout_of(result)
          (result[:stdout] || result['stdout'] || '').to_s
        end

        def stderr_of(result)
          (result[:stderr] || result['stderr'] || '').to_s
        end

        def run_git(exec, args, cwd = nil)
          result = run_git_allow_fail(exec, args, cwd)
          raise git_error(args, result, cwd) unless exit_code(result).zero?

          result
        end

        def run_git_allow_fail(exec, args, cwd = nil)
          pinned = Hermetic.pin_config(args)
          return exec.call(pinned, { cwd: }) unless cwd.nil?

          exec.arity == 2 ? exec.call(pinned, nil) : exec.call(pinned)
        end
      end

      # Non-git OS helpers invoked through git's `!` alias escape hatch.
      module Shell
        SHELL_ALIAS = 'molecule-archiver-shell'

        module_function

        def run_program(exec, program, args)
          Git.run_git_allow_fail(exec, ['-c', "alias.#{SHELL_ALIAS}=!#{program}", SHELL_ALIAS, *args])
        end

        def real_path(exec, path)
          attempts = [['readlink', ['-f', '--', path]], ['realpath', ['--', path]]]
          attempts.each do |program, args|
            res = run_program(exec, program, args)
            resolved = Git.stdout_of(res).sub(/\r?\n\z/, '')
            return resolved if Git.exit_code(res).zero? && !resolved.empty?
          end
          nil
        end
      end

      # POSIX workspace-relative path conversion and containment helpers.
      module PathUtils
        module_function

        def to_workspace_path(workspace_root, absolute_path)
          rel = Pathname.new(absolute_path).relative_path_from(Pathname.new(workspace_root)).to_s
          return '.' if rel.empty? || rel == '.'
          return nil if rel == '..' || rel.start_with?('../') || Pathname.new(rel).absolute?

          rel
        rescue ArgumentError
          nil
        end

        def inside?(workspace_root, candidate)
          !to_workspace_path(File.expand_path(workspace_root), File.expand_path(candidate)).nil?
        end
      end
    end
  end
end
