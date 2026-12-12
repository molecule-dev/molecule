# frozen_string_literal: true

require_relative 'command_position'
require_relative 'no_test_run'
require_relative 'support'
require_relative 'suite_overlap/diagnosis'
require_relative 'suite_overlap/posix_path'
require_relative 'suite_overlap/redirects'
require_relative 'suite_overlap/scoped_rerun'
require_relative 'suite_overlap/selections'
require_relative 'suite_overlap/target_key'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Suite target keying, overlap rules, scoped rerun composition, and diagnosis classification.
        module SuiteOverlap
          PLATFORM_PROOF = Diagnosis::PLATFORM_PROOF
          HEREDOC_STRIP_RE = /<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/
          NAMES_CONFIG_RE = /(?:\A|\s)(?:-c|--config)(?:\s+|=)/

          module_function

          def without_heredocs(command)
            command.to_s.gsub(HEREDOC_STRIP_RE, ' ')
          end

          def suite_command_target(command)
            TargetKey.suite_command_target(command)
          end

          def playwright_command_target(command, last = nil)
            TargetKey.playwright_command_target(command, last)
          end

          def names_suite_config?(command)
            NAMES_CONFIG_RE.match?(command.to_s)
          end

          singleton_class.alias_method(:names_suite_config, :names_suite_config?)

          def with_suite_config(command, config)
            return command if config.nil? || config.empty?

            run = Selections.playwright_statement(command)
            return command if run.nil? || names_suite_config?(command[run[:start]...run[:end]].to_s)

            "#{command[0...run[:afterRunner]]} --config #{Support.shell_quote(config)}#{command[run[:afterRunner]..]}"
          end

          def scoped_rerun_command(command, locations, *rest)
            run = Selections.playwright_statement(command)
            return command if run.nil?

            excluded, config, cwd, env, options = rest
            spec = { locations: locations, excluded: excluded, config: config, cwd: cwd, options: options || {} }
            parts = ScopedRerun.build_parts(command, run, spec)
            combined = "#{parts[:scoped]}#{parts[:rerun_tail]}"
            with_run_env(Redirects.redirect_runner_outputs_to_fresh_files(combined), env || [])
          end

          def with_run_env(command, settings = [])
            Diagnosis.with_run_env(command, settings)
          end

          def suite_run_directory(command, cwd = nil)
            Selections.suite_run_directory(command, cwd)
          end

          def resolve_playwright_selection_paths(command, cwd = nil)
            Selections.resolve_playwright_selection_paths(command, cwd)
          end

          def suite_run_in_the_way(candidate, in_flight)
            target = Support.fetch_key(candidate, :target)
            Array(in_flight).find do |run|
              Support.fetch_key(run, :runsSuite) &&
                Support.fetch_key(run, :target) == target &&
                !Support.fetch_key(run, :stoppedByCommand)
            end
          end

          def platform_proof_launch?(input)
            Diagnosis.platform_proof_launch?(input)
          end

          singleton_class.alias_method(:is_platform_proof_launch, :platform_proof_launch?)

          def diagnosis_run?(command, context = nil)
            Diagnosis.diagnosis_run?(command, context)
          end

          singleton_class.alias_method(:is_diagnosis_run, :diagnosis_run?)
        end
      end
    end
  end
end
