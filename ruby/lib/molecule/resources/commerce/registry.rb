# frozen_string_literal: true

require_relative 'room_type'
require_relative 'product'
require_relative 'cart'
require_relative 'inventory'
require_relative 'order'
require_relative 'invoice'
require_relative 'payment'
require_relative 'payment_method'

module Molecule
  module Resources
    # Registry for the 8 Commerce resource packages.
    module Commerce
      RESOURCES = [RoomType, Product, Cart, Inventory, Order, Invoice, Payment, PaymentMethod].freeze
      DECLARATIVE = [RoomType, Product, Cart, Inventory, Order, PaymentMethod].freeze

      class << self
        def prepare_all(db = nil)
          RESOURCES.each { |resource| resource.prepare(db) }
        end

        def mount_all(router = Router.new, invoice_prefix: '/invoices')
          DECLARATIVE.each { |res| router.mount_declarative(res::ROUTES, res.request_handler_map) }
          Invoice.mount_invoice_routes(router, prefix: invoice_prefix)
          router
        end
      end
    end
  end
end
