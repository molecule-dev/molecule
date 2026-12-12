# frozen_string_literal: true

require 'json'
require_relative 'support'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Bulk POSIX tar transfer via Docker's /containers/{id}/archive endpoints.
        module Archive
          TRANSFER_TIMEOUT_MS = 600_000

          module_function

          def assert_absolute_path(path)
            return if path.is_a?(String) && path.start_with?('/') && !path.include?('..') && !path.include?("\0")

            raise "Invalid sandbox path #{JSON.generate(path.to_s[0, 64])}: " \
                  'must be absolute and free of ".." segments'
          end

          def export_container_files(ctx, container_id, path)
            assert_absolute_path(path)
            download = Support.fetch_key(ctx, :download)
            Support.invoke_positional(
              download, "/containers/#{container_id}/archive?path=#{Support.encode_component(path)}",
              TRANSFER_TIMEOUT_MS
            )
          end

          def import_container_files(ctx, container_id, path, archive)
            assert_absolute_path(path)
            upload = Support.fetch_key(ctx, :upload)
            Support.invoke_positional(
              upload, "/containers/#{container_id}/archive?path=#{Support.encode_component(path)}",
              archive, TRANSFER_TIMEOUT_MS
            )
            nil
          end
        end
      end
    end
  end
end
