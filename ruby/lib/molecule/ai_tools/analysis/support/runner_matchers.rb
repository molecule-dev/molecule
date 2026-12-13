# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Analysis
        module Support
          # Suite-runner and inline-script classification fallbacks matching utilities.ts and inline-script.ts.
          module RunnerMatchers
            SUITE_RUN_COMMANDS = [
              /\Aplaywright\s+test\b/,
              /\Avitest\b/,
              /\Ahurl\s+[^|\n]*(?:--test|\.hurl)/,
              /\Arun-(?:api-)?(?:hurl-)?tests?[\w-]*\.sh\b/
            ].freeze

            INLINE_INTERPRETERS = %w[python node nodejs perl ruby php].to_set.freeze
            PYTHON_RE = /\Apython(?:3(?:\.\d+)?)?\z/
            INLINE_FLAG_RE = /\A(?:-[A-Za-z]*[ce]|--(?:eval|print)(?:=|\z))/
            HEREDOC_RE = /\A<<-?\s*['"]?[A-Za-z_]/
            LOCAL_UTILITIES = %w[
              cat cd cp echo grep head ls mkdir mv rm sort tail test wc
            ].to_set.freeze

            EXTERNAL_EFFECT_RE = %r{
              \b(?:curl|wget|aria2c|rsync|scp|sftp|ftp|ssh|urllib3?|httpx|aiohttp|axios|requests|
              fetch|XMLHttpRequest|socket|net\.connect|https?://|npm|npx|pnpm|yarn|bun|pip3?|conda|
              cargo|gem|composer|playwright|vitest|jest|hurl|vite|tsc|webpack|esbuild|rollup|docker|
              cmake|gradle|mvn|make|subprocess|Popen|child_process|execSync|spawnSync|git|psql|mysql|
              mongosh?|redis-cli|sqlite3)\b|
              \bos\.system\b|\b(?:http\.server|flask|fastapi|uvicorn|gunicorn)\b|/dev/(?:tcp|udp)
            }ix

            SERVER_PROGRAM_RE = /
              \bserver\.[cm]?[jt]s\b|
              \b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve|preview)\b|
              \bvite\s+(?:preview|dev|serve)\b|
              \bvite(?![.\w-])(?!\s+(?:build|optimize)\b)|
              \bnext\s+(?:start|dev)\b|
              \b(?:uvicorn|gunicorn)\b|\bflask\s+run\b|\bpython\d?\s+-m\s+http\.server\b
            /x

            module_function

            def suite_run_statements(command)
              text = Analysis::Support.logical_command_text(command)
              return [] if NoTestRun.command_runs_no_tests?(text)

              CommandPosition.command_segments(text).filter_map do |segment|
                seg_text = segment[:text]
                matched = SUITE_RUN_COMMANDS.any? { |re| re.match?(seg_text) }
                seg_text if matched && !NoTestRun.command_runs_no_tests?(seg_text)
              end
            end

            def suite_run_command?(command)
              !suite_run_statements(command).empty?
            end

            def playwright_run_command?(command)
              return false if NoTestRun.command_runs_no_tests?(command)

              CommandPosition.command_segments(command).any? { |seg| /\Aplaywright\s+test\b/.match?(seg[:text]) }
            end

            def inline_local_script_command(command)
              return nil unless command.is_a?(String) && !command.strip.empty?
              return nil if EXTERNAL_EFFECT_RE.match?(command)
              return nil if suite_run_command?(command) || starts_server_program?(command)

              match_local_interpreter(command)
            end

            def match_local_interpreter(command)
              interpreter = nil
              CommandPosition.command_segments(command).each do |segment|
                inline = inline_program(segment)
                if inline
                  interpreter ||= inline
                elsif !LOCAL_UTILITIES.include?(segment[:program])
                  return nil
                end
              end
              interpreter
            end

            def inline_program(segment)
              name = segment[:program].to_s.sub(%r{\A.*/}, '')
              return nil unless PYTHON_RE.match?(name) || INLINE_INTERPRETERS.include?(name)

              args = Array(segment[:args]).map { |arg| strip_outer_quotes(arg) }
              args.any? { |arg| inline_arg?(arg) } ? name : nil
            end

            def inline_arg?(arg)
              arg == '-' || HEREDOC_RE.match?(arg) || INLINE_FLAG_RE.match?(arg)
            end

            def strip_outer_quotes(arg)
              return arg[1...-1] if arg.length >= 2 && ["'", '"'].include?(arg[0]) && arg[-1] == arg[0]

              arg
            end

            def starts_server_program?(command)
              if defined?(Molecule::Core::AiTools::Core::ServerCommand) &&
                 Molecule::Core::AiTools::Core::ServerCommand.respond_to?(:starts_server_program?)
                return Molecule::Core::AiTools::Core::ServerCommand.starts_server_program?(command)
              end

              CommandPosition.command_segments(command).any? { |seg| SERVER_PROGRAM_RE.match?(seg[:text]) }
            end
          end
        end
      end
    end
  end
end
