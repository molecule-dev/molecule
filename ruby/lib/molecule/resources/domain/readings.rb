# frozen_string_literal: true

require_relative 'readings/service'

module Molecule
  module Resources
    module Domain
      # Ruby port of @molecule/api-resource-readings (1.1.1).
      module Readings
        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
          def mount_readings_routes(router, prefix: '') = Mount.mount_readings_routes(router, prefix:)

          def create_readings_router
            router = Router.new
            Mount.mount_readings_routes(router)
            router
          end
        end
      end
    end
  end
end
