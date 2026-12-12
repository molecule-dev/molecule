# frozen_string_literal: true

require_relative '../support'
require_relative 'selections'

module Molecule
  module Core
    module AiTools
      module Analysis
        module SuiteOverlap
          # Builds scoped Playwright rerun statements, preserving flags and exclusion grep filters.
          module ScopedRerun
            PLATFORM_RECORDING_TRACE_RE = /\s*--trace=retain-on-failure(?![\w-])/
            LAST_FAILED_RE = /\s*--last-failed(?!-)/
            RETRIES_FLAG_RE = /\s*--retries(?:[= ]\d+)?/

            module_function

            def build_parts(command, run, spec)
              kept = Support.fetch_key(spec[:options], :suiteSettings) == true
              narrowed = Selections.playwright_locations(spec[:locations], command, spec[:cwd])
              {
                scoped: build_scoped_statement(command, run, narrowed, spec, kept),
                rerun_tail: build_rerun_tail(command, run)
              }
            end

            def build_scoped_statement(command, run, narrowed, spec, kept)
              dropped = drop_rerun_args(command[run[:afterRunner]...run[:end]].to_s, narrowed, kept)
              extras = rerun_extras(command, command[run[:start]...run[:end]].to_s, spec, kept)
              "#{command[0...run[:afterRunner]]} #{narrowed.join(' ')}#{extras}#{dropped}"
            end

            def build_rerun_tail(command, run)
              tail = command[run[:end]..].to_s
              Support.suite_run_statements(tail).empty? ? tail : ''
            end

            def drop_rerun_args(args, narrowed, kept_settings)
              cleaned = Selections.drop_superseded_selections(args, narrowed)
              cleaned = cleaned.gsub(PLATFORM_RECORDING_TRACE_RE, '') if kept_settings
              cleaned.gsub(LAST_FAILED_RE, '').gsub(RETRIES_FLAG_RE, '')
            end

            def rerun_extras(command, statement, spec, kept_settings)
              retries = kept_settings ? '' : ' --retries=0'
              carry = config_carry_flag(statement, spec[:config])
              invert = build_invert_flag(command, spec[:excluded])
              "#{retries}#{carry}#{invert}"
            end

            def config_carry_flag(statement, config)
              return '' if config.nil? || config.empty? || SuiteOverlap.names_suite_config?(statement)

              " --config #{Support.shell_quote(config)}"
            end

            def build_invert_flag(command, excluded)
              list = Array(excluded)
              return '' if list.empty? || /--grep-invert\b/.match?(command)

              escaped = list.map { |title| title.to_s.gsub(/\s+/, ' ').strip }.reject(&:empty?)
                            .map { |title| Support.escape_js_regexp(title) }.join('|')
              " --grep-invert #{Support.shell_quote(escaped)}"
            end
          end
        end
      end
    end
  end
end
