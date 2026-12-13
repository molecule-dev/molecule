# frozen_string_literal: true

require_relative 'course/service'

module Molecule
  module Resources
    module Domain
      # Ruby port of @molecule/api-resource-course (1.0.8).
      module Course
        class << self
          def prepare(db = nil)
            Support.register_locales('@molecule/api-locales-resource-course')
            Support.apply_schema(SCHEMA_SQL, db)
          end
        end
      end
    end
  end
end
