# frozen_string_literal: true

require_relative 'firmware/mount'

module Molecule
  module Resources
    module Domain
      # Ruby port of @molecule/api-resource-firmware (1.1.1).
      module Firmware
        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
          def prepare_companion(db = nil) = Support.apply_schema(COMPANION_SQL, db)

          def mount_firmware_routes(router, require_device_token:, prefix: '')
            Mount.mount_firmware_routes(router, require_device_token:, prefix:)
          end

          def create_firmware_router(require_device_token:)
            router = Router.new
            Mount.mount_firmware_routes(router, require_device_token:)
            router
          end
        end
      end
    end
  end
end
