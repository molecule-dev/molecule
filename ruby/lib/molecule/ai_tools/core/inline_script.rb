# frozen_string_literal: true

require_relative 'part2_bridge'
require_relative 'server_command'

module Molecule
  module Core
    module AiTools
      # Detects inline local text-transform scripts that deserve a short runaway budget.
      module InlineScript
        INLINE_SCRIPT_BUDGET_MS = 20_000
        INLINE_INTERPRETERS = Set.new(%w[python node nodejs perl ruby php]).freeze
        PYTHON = /\Apython(?:3(?:\.\d+)?)?\z/
        INLINE_FLAG = /\A(?:-[A-Za-z]*[ce]|--(?:eval|print)(?:=|\z))/
        HEREDOC = /\A<<-?\s*['"]?[A-Za-z_]/
        EXTERNAL_EFFECT = %r{
          \b(?:curl|wget|aria2c|rsync|scp|sftp|ftp|ssh|urllib3?|httpx|aiohttp|axios|requests|fetch|
          XMLHttpRequest|socket|net\.connect|https?://|npm|npx|pnpm|yarn|bun|pip3?|conda|cargo|gem|
          composer|playwright|vitest|jest|hurl|vite|tsc|webpack|esbuild|rollup|docker|cmake|gradle|
          mvn|make|subprocess|Popen|child_process|execSync|spawnSync|git|psql|mysql|mongosh?|
          redis-cli|sqlite3)\b|\bos\.system\b|\b(?:http\.server|flask|fastapi|uvicorn|gunicorn)\b|
          /dev/(?:tcp|udp)
        }ix
        LOCAL_UTILITY = Set.new(%w[cat cd cp echo grep head ls mkdir mv rm sort tail test wc]).freeze

        class << self
          def inline_local_script_command(command)
            return nil if non_local_command?(command)

            find_local_interpreter(command)
          end

          def inline_script_runaway_sentence(interpreter, seconds)
            "#{interpreter} ran #{seconds} s without finishing on a local text transform — that is a " \
              'runaway (e.g. regex backtracking on a large file), not slow work; do not move it to the ' \
              'background. Rewrite the transform (a non-backtracking pattern, or a plain string split), ' \
              'or check whether the step is needed at all.'
          end

          private

          def non_local_command?(command)
            return true if !command.is_a?(String) || command.strip.empty?
            return true if EXTERNAL_EFFECT.match?(command)

            suite_run?(command) || ServerCommand.starts_server_program?(command)
          end

          def suite_run?(command)
            defined?(Utilities) ? Utilities.suite_run_command?(command) : false
          end

          def find_local_interpreter(command)
            segments = Part2Bridge.call_part2(:Analysis, :CommandPosition, :command_segments, command) { [] }
            interpreter = nil
            segments.each do |segment|
              inline = inline_program(segment)
              interpreter ||= inline
              return nil if inline.nil? && !LOCAL_UTILITY.include?(Support.lookup(segment, :program).to_s)
            end
            interpreter
          end

          def inline_program(segment)
            name = Support.lookup(segment, :program).to_s.sub(%r{\A.*/}, '')
            return nil unless PYTHON.match?(name) || INLINE_INTERPRETERS.include?(name)

            inline_arg?(Support.lookup(segment, :args)) ? name : nil
          end

          def inline_arg?(args)
            Array(args).any? do |raw|
              arg = raw.to_s.sub(/\A(["'])(.*)\1\z/, '\2')
              arg == '-' || HEREDOC.match?(arg) || INLINE_FLAG.match?(arg)
            end
          end
        end
      end
    end
  end
end
