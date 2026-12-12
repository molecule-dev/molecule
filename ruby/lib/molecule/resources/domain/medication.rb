# frozen_string_literal: true

require_relative 'medication/service'

module Molecule
  module Resources
    module Domain
      # Ruby port of @molecule/api-resource-medication (1.1.1).
      module Medication
        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
          def mount_medication_routes(router, prefix: '') = Mount.mount_medication_routes(router, prefix:)

          def create_medication_router
            router = Router.new
            Mount.mount_medication_routes(router)
            router
          end
        end
      end
    end
  end
end
