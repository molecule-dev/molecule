# frozen_string_literal: true

require_relative '../../secrets'
require_relative 'flyio_sprites/access_shim'
require_relative 'flyio_sprites/egress'
require_relative 'flyio_sprites/errors'
require_relative 'flyio_sprites/http_client'
require_relative 'flyio_sprites/http_sprite'
require_relative 'flyio_sprites/names'
require_relative 'flyio_sprites/provider'
require_relative 'flyio_sprites/provider_helpers'
require_relative 'flyio_sprites/provider_lifecycle'
require_relative 'flyio_sprites/sandbox'
require_relative 'flyio_sprites/sandbox_spawn'
require_relative 'flyio_sprites/services'

Molecule::Secrets.register_package('@molecule/api-code-sandbox-flyio-sprites')

module Molecule
  module Providers
    module CodeSandbox
      # Fly Sprites (sprites.dev) code-sandbox provider (@molecule/api-code-sandbox-flyio-sprites).
      module FlyioSprites
        SpritesSandboxProvider = Provider

        class << self
          def create_provider(config = {}, client = nil, **)
            Provider.new(config, client, **)
          end

          def new(config = {}, client = nil, **)
            Provider.new(config, client, **)
          end

          def provider
            @provider ||= create_provider
          end

          def reset_provider!
            @provider = nil
          end

          def sprite_name_for(prefix, project_id) = Names.sprite_name_for(prefix, project_id)
          def map_sprite_status(status) = Names.map_sprite_status(status)
          def render_platform_env(env) = Names.render_platform_env(env)
          def ensure_service(sprite, spec) = Services.ensure_service(sprite, spec)
          def shell_quote(value) = Dispatch.shell_quote(value)
        end
      end
    end
  end
end
