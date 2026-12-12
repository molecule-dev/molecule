# frozen_string_literal: true

require 'json'
require_relative '../../../i18n'
require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        # Supervised service reconciliation (stop/delete/recreate/verify) for Sprites.
        module Services
          module_function

          def ensure_service(sprite, spec)
            desired = normalize_spec(spec)
            existing = get_service_or_null(sprite, desired[:name])
            matches = matches_definition?(existing, desired)
            stop_and_delete(sprite, desired[:name]) if existing && !matches
            recreate_service(sprite, desired) if !existing || !matches
            verify_service!(sprite, desired)
            nil
          end

          def get_service_or_null(sprite, name)
            Dispatch.invoke(sprite, %i[get_service getService], name)
          rescue StandardError => e
            return nil if /not found/i.match?(e.message.to_s) || Dispatch.not_found?(e)

            raise
          end

          def matches_definition?(definition, desired)
            return false unless definition
            return false unless core_fields_match?(definition, desired)

            desired_env = desired[:env]
            return true if desired_env.nil?

            env_matches?(Dispatch.read_attr(definition, :env) || {}, desired_env)
          end

          def normalize_spec(spec)
            norm = Dispatch.normalize_hash(spec)
            {
              name: norm[:name], cmd: norm[:cmd], args: Array(norm[:args]),
              dir: norm[:dir], env: norm[:env], httpPort: Dispatch.pick_opt(norm, :httpPort, :http_port)
            }
          end

          def core_fields_match?(definition, desired)
            cmd_and_args_match?(definition, desired) && dir_and_port_match?(definition, desired)
          end

          def cmd_and_args_match?(definition, desired)
            Dispatch.read_attr(definition, :cmd) == desired[:cmd] &&
              JSON.generate(Array(Dispatch.read_attr(definition, :args))) == JSON.generate(desired[:args])
          end

          def dir_and_port_match?(definition, desired)
            def_dir = Dispatch.read_attr(definition, :dir).to_s
            def_port = Dispatch.read_attr(definition, :httpPort, :http_port)
            def_dir == desired[:dir].to_s && (desired[:httpPort].nil? || def_port == desired[:httpPort])
          end

          def env_matches?(current_env, desired_env)
            cur = current_env.transform_keys(&:to_s)
            des = desired_env.transform_keys(&:to_s)
            cur.length == des.length && des.all? { |k, v| cur.key?(k) && cur[k] == v }
          end

          def stop_and_delete(sprite, name)
            best_effort { Dispatch.invoke(sprite, %i[stop_service stopService], name) }
            best_effort { Dispatch.invoke(sprite, %i[delete_service deleteService], name) }
          end

          def recreate_service(sprite, desired)
            stream = Dispatch.invoke(sprite, %i[create_service createService], desired[:name],
                                     build_service_payload(desired))
            drain_stream(stream)
          end

          def build_service_payload(desired)
            payload = { cmd: desired[:cmd], args: desired[:args] }
            payload[:dir] = desired[:dir] unless desired[:dir].to_s.empty?
            payload[:env] = desired[:env] if desired[:env]
            payload[:httpPort] = desired[:httpPort] unless desired[:httpPort].nil?
            payload
          end

          def drain_stream(stream)
            return unless stream.respond_to?(:each)

            best_effort { stream.each { |_event| nil } }
          end

          def verify_service!(sprite, desired)
            final = get_service_or_null(sprite, desired[:name])
            return if matches_definition?(final, desired)

            raise Error, Molecule::I18n.t(
              'codeSandbox.sprites.error.serviceDefinition',
              { name: desired[:name] },
              default: 'Service "{{name}}" did not take the requested definition — ' \
                       'a running service silently keeps its old command (stop it first).'
            )
          end

          def best_effort
            yield
          rescue StandardError
            nil
          end
        end
      end
    end
  end
end
