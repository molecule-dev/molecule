# frozen_string_literal: true

require_relative 'support/source_code'
require_relative 'support/command_plan'
require_relative 'support/redaction'
require_relative 'support/runner_matchers'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Internal bridge to sibling Core helpers with standalone fallbacks.
        module Support
          module_function

          def code_with_module_specifiers(source)
            core_delegate(:SourceCode, :code_with_module_specifiers, source) do
              SourceCode.code_with_module_specifiers(source)
            end
          end

          def logical_command_text(command)
            core_delegate(:CommandPlan, :logical_command_text, command) do
              CommandPlan.logical_command_text(command)
            end
          end

          def shell_quote(str)
            core_delegate(:Utilities, :shell_quote, str) { Redaction.shell_quote(str) }
          end

          def redact_secrets(str)
            core_delegate(:Utilities, :redact_secrets, str) { Redaction.redact_secrets(str) }
          end

          def matching_excluded_titles(heading, excluded)
            core_delegate(:Utilities, :matching_excluded_titles, heading, excluded) do
              Redaction.matching_excluded_titles(heading, excluded)
            end
          end

          def suite_run_statements(command)
            core_delegate(:Utilities, :suite_run_statements, command) do
              RunnerMatchers.suite_run_statements(command)
            end
          end

          def suite_run_command?(command)
            core_delegate(:Utilities, :suite_run_command?, command) do
              RunnerMatchers.suite_run_command?(command)
            end
          end

          def playwright_run_command?(command)
            core_delegate(:Utilities, :playwright_run_command?, command) do
              RunnerMatchers.playwright_run_command?(command)
            end
          end

          def inline_local_script_command(command)
            core_delegate(:InlineScript, :inline_local_script_command, command) do
              RunnerMatchers.inline_local_script_command(command)
            end
          end

          def fetch_key(hash, key)
            return nil unless hash.is_a?(Hash)

            sym = key.to_sym
            return hash[sym] if hash.key?(sym)

            hash[key.to_s]
          end

          def escape_js_regexp(text)
            text.to_s.gsub(/[.*+?^${}()|\[\]\\]/, '\\\\\&')
          end

          def core_delegate(mod_name, method_name, *)
            if defined?(Molecule::Core::AiTools::Core) && Molecule::Core::AiTools::Core.const_defined?(mod_name, false)
              target = Molecule::Core::AiTools::Core.const_get(mod_name, false)
              return target.public_send(method_name, *) if target.respond_to?(method_name)
            end
            yield
          end
        end
      end
    end
  end
end
