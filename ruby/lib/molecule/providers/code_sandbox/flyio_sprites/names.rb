# frozen_string_literal: true

require 'json'
require_relative '../../../i18n'
require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        MAX_NAME_LENGTH = 63
        ENV_NAME_PATTERN = /\A[A-Za-z_][A-Za-z0-9_]*\z/

        # Sprite naming, status projection, and /etc/mol/env rendering helpers.
        module Names
          module_function

          def sprite_name_for(prefix, project_id)
            sanitized = project_id.to_s.downcase.gsub(/[^a-z0-9-]+/, '-').gsub(/\A-+|-+\z/, '')
            raise Error, "Cannot derive a sprite name from project id #{JSON.generate(project_id)}." if sanitized.empty?

            "#{prefix}#{sanitized}"[0, MAX_NAME_LENGTH]
          end

          def map_sprite_status(status)
            case status.to_s.downcase
            when 'running' then 'running'
            when 'warm' then 'sleeping'
            when 'cold' then 'stopped'
            else 'creating'
            end
          end

          def assert_env_names(env)
            return unless env.is_a?(Hash)

            env.each_key do |raw_name|
              name = raw_name.to_s
              next if ENV_NAME_PATTERN.match?(name)

              raise Error, Molecule::I18n.t(
                'codeSandbox.flyio.error.badEnvName',
                { name: },
                default: 'Invalid environment variable name "{{name}}" — must match [A-Za-z_][A-Za-z0-9_]*.'
              )
            end
          end

          def render_platform_env(env)
            assert_env_names(env)
            lines = (env || {}).map do |key, value|
              clean = value.to_s.gsub(/[\r\n]/, '').gsub("'", %q('"'"'))
              "export #{key}='#{clean}'"
            end
            "#{lines.join("\n")}\n"
          end
        end
      end
    end
  end
end
