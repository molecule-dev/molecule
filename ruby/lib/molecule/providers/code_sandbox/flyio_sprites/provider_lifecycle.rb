# frozen_string_literal: true

require_relative '../../../i18n'
require_relative 'access_shim'
require_relative 'errors'
require_relative 'sandbox'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        # Creation adoption, platform env setup, and pagination mixin for FlyioSprites::Provider.
        module ProviderLifecycle
          private

          def create_or_adopt(sprite_name, norm)
            Dispatch.invoke(@client, %i[create_sprite createSprite], sprite_name, build_create_opts(norm))
          rescue StandardError => e
            raise unless /already exists/i.match?(e.message.to_s)

            @logger.info("Adopting existing sprite #{sprite_name}")
            Dispatch.invoke(@client, %i[get_sprite getSprite], sprite_name)
          end

          def apply_creation_policies(sprite, env)
            platform_env = AccessShim.build_platform_env(env, @extra_vite_allowed_hosts)
            write_platform_files!(sprite, AccessShim.platform_setup_command(platform_env))
            return unless @default_network_rules && !@default_network_rules.empty?

            Dispatch.invoke(sprite, %i[update_network_policy updateNetworkPolicy], { rules: @default_network_rules })
          end

          def write_platform_files!(sprite, cmd)
            result = exec_platform_write(sprite, cmd)
            return if result[:exitCode].zero?

            raise Error, Molecule::I18n.t(
              'codeSandbox.sprites.error.envWrite',
              { error: result[:stderr] },
              default: 'Writing the /etc/mol platform files failed: {{error}}'
            )
          end

          def exec_platform_write(sprite, cmd)
            Dispatch.to_exec_result(Dispatch.invoke(sprite, %i[exec_file execFile], 'sh', ['-c', cmd]))
          rescue StandardError => e
            recovered = Dispatch.extract_exec_result(e)
            return recovered if recovered

            raise
          end

          def build_sandbox(sprite, status)
            Sandbox.new(sprite, status, on_unsupported_file_watch: method(:warn_no_file_watch), clock: @clock)
          end

          def warn_no_file_watch
            should_warn = @warn_mutex.synchronize do
              next false if @warned_no_file_watch

              @warned_no_file_watch = true
              true
            end
            return unless should_warn

            @logger.warn(
              'onFileChange is not supported by the Fly Sprites sandbox provider — the callback will ' \
              'never fire; poll with readDir/readFile if you need change detection.'
            )
          end

          def each_sprite_info
            out = []
            token = nil
            loop do
              page = fetch_sprites_page(token)
              out.concat(Array(Dispatch.read_attr(page, :sprites)))
              token = next_continuation_token(page)
              break unless token
            end
            out
          end

          def next_continuation_token(page)
            return nil unless Dispatch.read_attr(page, :hasMore, :has_more)

            Dispatch.read_attr(page, :nextContinuationToken, :next_continuation_token)
          end

          def fetch_sprites_page(token)
            opts = { prefix: @prefix, maxResults: 50 }
            opts[:continuationToken] = token if token
            Dispatch.invoke(@client, %i[list_sprites listSprites], opts)
          end
        end
      end
    end
  end
end
