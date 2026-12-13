# frozen_string_literal: true

require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Shell-quoting and environment helpers shared by exec and file operations.
        module Utilities
          ENV_NAME_PATTERN = /\A[A-Za-z_][A-Za-z0-9_]*\z/

          module_function

          def shell_quote(value)
            "'#{value.to_s.gsub("'", "'\\\\''")}'"
          end

          def render_env_exports(env)
            return [] unless env

            env.map { |name, value| format_export(name.to_s, value) }
          end

          def format_export(name, value)
            unless ENV_NAME_PATTERN.match?(name)
              raise Support.translate(
                'codeSandbox.flyio.error.badEnvName',
                { name: },
                default: 'Invalid environment variable name "{{name}}" — must match [A-Za-z_][A-Za-z0-9_]*.'
              )
            end

            "export #{name}=#{shell_quote(value)}"
          end
        end
      end
    end
  end
end
