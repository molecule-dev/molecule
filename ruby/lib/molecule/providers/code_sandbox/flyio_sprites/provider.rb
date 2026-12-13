# frozen_string_literal: true

require_relative 'egress'
require_relative 'errors'
require_relative 'names'
require_relative 'provider_helpers'
require_relative 'provider_lifecycle'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        DEFAULT_BASE_URL = 'https://api.sprites.dev'
        DEFAULT_NAME_PREFIX = 'mol-'

        # Fly Sprites implementation of Molecule's SandboxProvider contract.
        class Provider
          include ProviderHelpers
          include ProviderLifecycle

          attr_reader :name

          def initialize(config = {}, client_override = nil, **kwargs)
            merged = merge_config(config, kwargs)
            @env = merged[:env] || ENV
            @name = 'sprites'
            @warned_no_file_watch = false
            @warn_mutex = Mutex.new
            init_config(merged)
            @client = resolve_client(merged, client_override)
          end

          def create(config)
            norm = Dispatch.normalize_hash(config)
            assert_no_template!(norm)
            Names.assert_env_names(norm[:env] || {})
            sprite_name = Names.sprite_name_for(@prefix, Dispatch.pick_opt(norm, :projectId, :project_id))
            sprite = create_or_adopt(sprite_name, norm)
            apply_creation_policies(sprite, norm[:env] || {})
            build_sandbox(sprite, Names.map_sprite_status(Dispatch.read_attr(sprite, :status) || 'running'))
          end

          def get(id)
            sprite = Dispatch.invoke(@client, %i[get_sprite getSprite], id)
            build_sandbox(sprite, Names.map_sprite_status(Dispatch.read_attr(sprite, :status)))
          rescue StandardError => e
            return nil if Dispatch.not_found?(e)

            raise
          end

          def describe(id)
            project_descriptor(Dispatch.invoke(@client, %i[get_sprite getSprite], id))
          rescue StandardError => e
            return nil if Dispatch.not_found?(e)

            raise
          end

          def list(_user_id = nil)
            each_sprite_info.map do |info|
              sprite = Dispatch.invoke(@client, %i[sprite], Dispatch.read_attr(info, :name).to_s)
              build_sandbox(sprite, Names.map_sprite_status(Dispatch.read_attr(info, :status)))
            end
          end

          def find(query = nil)
            descriptors = each_sprite_info.map { |info| project_descriptor(info) }
            filter_descriptors(descriptors, Dispatch.normalize_hash(query))
          end

          def destroy(id)
            Dispatch.invoke(@client, %i[delete_sprite deleteSprite], id)
            nil
          rescue StandardError => e
            return nil if Dispatch.not_found?(e)

            raise
          end

          def verify_egress
            Egress.verify(
              client: @client, prefix: @prefix, default_network_rules: @default_network_rules,
              egress_propagation_ms: @egress_propagation_ms, egress_poll_ms: @egress_poll_ms,
              sleeper: @sleeper, clock: @clock, logger: @logger
            )
          end
        end
      end
    end
  end
end
