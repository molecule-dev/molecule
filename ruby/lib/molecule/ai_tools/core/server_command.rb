# frozen_string_literal: true

require_relative 'part2_bridge'

module Molecule
  module Core
    module AiTools
      # Segment-level classification helpers for ServerCommand.
      module ServerCommandRules
        BACKGROUNDED = /(?:^|[^&>])&(?!&|>)|\b(?:nohup|setsid)\b/
        SERVER_PROGRAM = /
          \bserver\.[cm]?[jt]s\b|
          \b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve|preview)\b|
          \bvite\s+(?:preview|dev|serve)\b|
          \bvite(?![.\w-])(?!\s+(?:build|optimize)\b)|
          \bnext\s+(?:start|dev)\b|
          \b(?:uvicorn|gunicorn)\b|
          \bflask\s+run\b|
          \bpython\d?\s+-m\s+http\.server\b
        /x
        SCRIPT_RUNNERS = Set.new(%w[bun deno node nodejs tsx ts-node]).freeze
        SERVER_PROGRAMS = Set.new(%w[bun deno flask gunicorn next node nodejs python python3
                                     tsx ts-node uvicorn vite]).freeze
        SCRIPT_FILE = /\.(?:[cm]?[jt]s|tsx)\z/
        TEST_FILE = %r{(?:\A|/)__tests__/|\.(?:test|spec)\.[cm]?[jt]sx?\z}
        SERVE_SCRIPTS = /\A(?:start|dev|serve|preview)\z/
        TEST_RUNNERS = /\A(?:hurl|jest|mocha|playwright|vitest)\z/
        STARTS_LISTENING = /\b(?:server|app)\.listen\s*\(/
        NODE_INLINE_FLAG = /\A(?:-[A-Za-z]*[ep]|--(?:eval|print)(?:=|\z))/
        PYTHON_INLINE_FLAG = /\A-[A-Za-z]*c\z/
        NODE_CHECK_FLAG = /\A(?:-c|--check)\z/
        NODE_EXECUTION_FLAG = /
          \A(?:-r(?:.|\z)|--require(?:=|\z)|--import(?:=|\z)|
          --experimental-loader(?:=|\z)|--loader(?:=|\z))
        /x

        module_function

        def bare(word)
          match = /\A(['"])(.*)\1\z/m.match(word.to_s)
          match ? match[2] : word.to_s
        end

        def inline_program?(seg)
          prog = Support.lookup(seg, :program).to_s
          flag = /\Apython(?:3(?:\.\d+)?)?\z/.match?(prog) ? PYTHON_INLINE_FLAG : NODE_INLINE_FLAG
          Array(Support.lookup(seg, :args)).any? { |word| bare(word) == '-' || flag.match?(bare(word)) }
        end

        def node_syntax_check?(seg)
          return false unless /\Anode(?:js)?\z/.match?(Support.lookup(seg, :program).to_s)

          check = false
          Array(Support.lookup(seg, :args)).each do |raw|
            word = bare(raw)
            return check if word == '--' || !word.start_with?('-')
            return false if NODE_EXECUTION_FLAG.match?(word)

            check = true if NODE_CHECK_FLAG.match?(word)
          end
          false
        end

        def runs_server_program?(seg)
          prog = Support.lookup(seg, :program).to_s
          return false if TEST_RUNNERS.match?(prog)
          return true if package_manager_serve?(prog, Support.lookup(seg, :args))
          return false unless SERVER_PROGRAMS.include?(prog)
          return false if inline_program?(seg) || node_syntax_check?(seg)

          SERVER_PROGRAM.match?(Support.lookup(seg, :text).to_s)
        end

        def package_manager_serve?(prog, args)
          return false unless /\A(?:npm|pnpm|yarn|bun)\z/.match?(prog)

          words = Array(args).map { |word| bare(word) }
          script = words[0] == 'run' ? words[1] : words[0]
          !script.nil? && SERVE_SCRIPTS.match?(script)
        end

        def script_path(seg)
          return nil unless runnable_script_segment?(seg)

          Array(Support.lookup(seg, :args)).map { |raw| bare(raw) }.find { |word| script_file_word?(word) }
        end

        def runnable_script_segment?(seg)
          SCRIPT_RUNNERS.include?(Support.lookup(seg, :program).to_s) &&
            !inline_program?(seg) && !node_syntax_check?(seg)
        end

        def script_file_word?(word)
          !word.start_with?('-') && SCRIPT_FILE.match?(word) && !TEST_FILE.match?(word)
        end
      end

      # Classifies foreground server launches and standalone browser probe scripts that never exit.
      module ServerCommand
        BACKGROUNDED = ServerCommandRules::BACKGROUNDED
        SERVER_PROGRAM = ServerCommandRules::SERVER_PROGRAM
        SERVER_OVER_BUDGET_ADVICE =
          'A server is not a bigger unit to split: it never exits, so stopped here it reports nothing. ' \
          'Start it with `run_in_background: true` (it keeps serving and hands back a task id to ' \
          '`wait_for_task`), or probe the API already running on :4000.'

        class << self
          def starts_server_program?(command)
            text = strip_heredocs(command)
            return false if BACKGROUNDED.match?(text)

            segments_of(text).any? { |seg| ServerCommandRules.runs_server_program?(seg) }
          end
          alias starts_server_program starts_server_program?

          def foreground_server_command(command, read_script)
            text = strip_heredocs(command)
            return nil if BACKGROUNDED.match?(text)

            segments_of(text).each do |seg|
              found = check_segment_server(seg, read_script)
              return found if found
            end
            nil
          end

          def foreground_browser_probe(command, read_script)
            text = strip_heredocs(command)
            return nil if BACKGROUNDED.match?(text)

            segments_of(text).each do |seg|
              found = check_segment_probe(seg, read_script)
              return found if found
            end
            nil
          end

          def server_command_refusal(server, budget_seconds)
            prog = Support.lookup(server, :program)
            "`#{prog}` starts a server, and a server never exits: run in the foreground it " \
              "would hold this tool for its whole #{budget_seconds} s budget and return nothing. Start it " \
              'with `run_in_background: true` and collect it with `wait_for_task`, or probe the API already ' \
              'running on :4000 with a command that finishes.'
          end

          private

          def strip_heredocs(command)
            Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :without_heredocs, command) do
              Part2Fallbacks.without_heredocs(command)
            end
          end

          def segments_of(text)
            Part2Bridge.call_part2(:Analysis, :CommandPosition, :command_segments, text) { [] }
          end

          def check_segment_server(seg, read_script)
            prog = Support.lookup(seg, :program).to_s
            return { program: prog } if ServerCommandRules.runs_server_program?(seg)

            script = ServerCommandRules.script_path(seg)
            source = script ? safe_read(read_script, script) : nil
            return nil unless source && server_source?(source)

            { program: "#{prog} #{script}" }
          end

          def server_source?(source)
            SERVER_PROGRAM.match?(source) || ServerCommandRules::STARTS_LISTENING.match?(source)
          end

          def check_segment_probe(seg, read_script)
            script = ServerCommandRules.script_path(seg)
            source = script ? safe_read(read_script, script) : nil
            return nil unless source

            leak = Part2Bridge.call_part2(:Playwright, :BrowserProbe, :standalone_browser_leak, source) { nil }
            leak&.merge(script:)
          end

          def safe_read(read_script, path)
            read_script.call(path)
          rescue StandardError
            nil
          end
        end
      end
    end
  end
end
