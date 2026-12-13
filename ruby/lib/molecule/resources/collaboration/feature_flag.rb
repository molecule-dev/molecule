# frozen_string_literal: true

require_relative 'feature_flag/router'

module Molecule
  module Resources
    module Collaboration
      # Ruby port of @molecule/api-resource-feature-flag (1.1.1).
      module FeatureFlag
        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def create_feature_flag_router
            router = Router.new
            Routes.mount_feature_flag_routes(router)
            router
          end
        end
      end
    end
  end
end
