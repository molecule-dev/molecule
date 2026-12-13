# frozen_string_literal: true

require_relative 'invoice/mount'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-invoice (1.1.1).
      module Invoice
        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
          def compute_totals(items, tax_rate) = Money.compute_totals(items, tax_rate)
          def to_invoice(row) = Money.to_invoice(row)
          def mount_invoice_routes(router, prefix: '') = Mount.mount_invoice_routes(router, prefix:)

          def create_invoice_router
            router = Router.new
            Mount.mount_invoice_routes(router)
            router
          end
        end
      end
    end
  end
end
