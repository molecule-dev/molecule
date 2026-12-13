# frozen_string_literal: true

require 'digest'
require_relative 'types'

module Molecule
  module Providers
    module CodeSandbox
      module Flyio
        # Sandbox identifiers, Fly app naming, volume naming, and Machine-state mapping.
        module Ids
          ID_SEPARATOR = ':'
          SLEEPING_STATES = %w[suspended suspending].freeze
          CREATING_STATES = %w[creating starting restarting updating replacing migrated].freeze
          FAILED_STATES = %w[failed launch_failed].freeze

          module_function

          def to_sandbox_id(app, machine_id)
            "#{app}#{ID_SEPARATOR}#{machine_id}"
          end

          def parse_sandbox_id(id)
            text = id.to_s
            index = text.index(ID_SEPARATOR)
            raise_bad_sandbox_id!(text) if index.nil? || index <= 0 || index == text.length - 1

            { app: text[0...index], machineId: text[(index + 1)..] }
          end

          def raise_bad_sandbox_id!(text)
            raise Support.translate(
              'codeSandbox.flyio.error.badSandboxId',
              { id: text },
              default: 'Invalid Fly sandbox id "{{id}}" — expected "<app>:<machineId>". ' \
                       'Fly Machine ids are only unique within an app, so a bare Machine id cannot be addressed.'
            )
          end

          def sanitize_app_name_part(value)
            value.to_s.downcase.gsub(/[^a-z0-9-]+/, '-').gsub(/-+/, '-').gsub(/\A-|-\z/, '')
          end

          def app_name_namespace(prefix)
            safe_prefix = sanitize_app_name_part(prefix)
            safe_prefix = 'mol-sandbox' if safe_prefix.empty?
            hashed_prefix = safe_prefix[0, 42].sub(/-+\z/, '')
            {
              prefix: safe_prefix,
              hashedPrefix: hashed_prefix,
              searchPrefixes: ["#{safe_prefix}-", "#{hashed_prefix}-"].uniq
            }
          end

          def app_name_for_project(prefix, project_id)
            namespace = app_name_namespace(prefix)
            safe_project = sanitize_app_name_part(project_id)
            raise_bad_project_id!(project_id) if safe_project.empty?

            readable = "#{namespace[:prefix]}-#{safe_project}"
            return readable if readable.length <= 63

            digest = Digest::SHA256.hexdigest("#{prefix}\0#{project_id}")[0, 20]
            "#{namespace[:hashedPrefix]}-#{digest}"
          end

          def raise_bad_project_id!(project_id)
            raise Support.translate(
              'codeSandbox.flyio.error.badProjectId',
              { projectId: project_id.to_s },
              default: 'Cannot derive a Fly app name from projectId "{{projectId}}" — no DNS-safe characters.'
            )
          end

          def map_machine_state(state)
            text = state.to_s
            return 'running' if text == 'started'
            return 'sleeping' if SLEEPING_STATES.include?(text)
            return 'creating' if CREATING_STATES.include?(text)

            'stopped'
          end

          def failed_state?(state)
            FAILED_STATES.include?(state.to_s)
          end

          def volume_name_stem(name)
            sanitized = name.to_s.downcase.gsub(/[^a-z0-9_]/, '_')
            "#{sanitized[0, 17]}_"
          end

          def volume_name(name, attempt_id)
            digest = Digest::SHA256.hexdigest("#{name}\0#{attempt_id}")[0, 12]
            "#{volume_name_stem(name)}#{digest}"
          end

          def workspace_volume_name(name)
            sanitized = name.to_s.downcase.gsub(/[^a-z0-9_]/, '_')
            return sanitized if sanitized.length <= 30

            digest = Digest::SHA256.hexdigest(name.to_s)[0, 12]
            "#{sanitized[0, 17]}_#{digest}"
          end
        end
      end
    end
  end
end
