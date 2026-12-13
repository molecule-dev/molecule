# frozen_string_literal: true

require_relative 'payment/plans'
require_relative 'payment/record_service'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-payment (1.0.11).
      module Payment
        class << self
          def prepare(db = nil)
            Support.register_locales('@molecule/api-locales-payment')
            Support.apply_schema(SCHEMA_SQL, db)
          end

          def plans = Plans.plans
          def register_plans(custom_plans) = Plans.register_plans(custom_plans)
          def plan_service = PlanService
          def record_service = RecordService
          def resource = RESOURCE
          def get_period_time(period) = Utilities.get_period_time(period)
        end
      end
    end
  end
end
