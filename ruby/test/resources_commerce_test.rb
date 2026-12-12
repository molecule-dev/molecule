# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers/sql/pool'
require_relative '../lib/molecule/providers/sql/store'
require_relative '../lib/molecule/resources/commerce/registry'

# SQLite request harness and published response comparison for commerce resources.
module ResourcesCommerceParitySupport
  C = Molecule::Resources::Commerce
  U1 = '11111111-1111-4111-8111-111111111111'
  U2 = '22222222-2222-4222-8222-222222222222'
  SESSIONS = { owner: { userId: U1 }, other: { userId: U2 }, admin: { userId: U1, isAdmin: true } }.freeze
  TIMESTAMPS = %w[createdAt updatedAt deletedAt expiresAt created_at updated_at paid_at].freeze
  UUID = /\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/i

  def prepare_commerce(name, resource, router: nil)
    @expected = self.class::REF.fetch(name).to_h
    @handlers = resource.request_handler_map if resource.respond_to?(:request_handler_map)
    @router = router
    resource.prepare
  end

  def action(label, handler, actor: nil, **request)
    compare_response(label, invoke(handler, actor:, **request))
  end

  def invoke(handler, actor: nil, **request)
    res = response_for(actor)
    @handlers.fetch(handler).call(C::Request.new(body: {}, **request), res)
    res
  end

  def route(label, method, path, actor: nil, **request)
    res = @router.dispatch(C::Request.new(method:, path:, body: {}, **request), response_for(actor))
    compare_response(label, res)
  end

  def response_for(actor)
    C::Response.new(locals: actor ? { session: SESSIONS.fetch(actor) } : {})
  end

  def compare_response(label, res)
    compare(label, { status: res.status_code, headers: res.headers, data: res.body })
    res.body
  end

  def compare(label, actual)
    json = JSON.parse(JSON.generate(actual))
    expected = normal(@expected.fetch(label), @ref_ids)
    result = normal(json, @ruby_ids)
    expected.nil? ? assert_nil(result, label) : assert_equal(expected, result, label)
  end

  def normal(value, ids, key = nil)
    case value
    when Hash then value.to_h { |field, entry| [field, normal(entry, ids, field)] }
    when Array then value.map { |entry| normal(entry, ids) }
    when String then normal_string(value, ids, key)
    else value
    end
  end

  def normal_string(value, ids, key)
    if TIMESTAMPS.include?(key)
      Time.parse(value)
      return '<time>'
    end
    return value unless UUID.match?(value) && ![U1, U2].include?(value)

    ids[value] ||= "uuid-#{ids.size + 1}"
  end
end

# Catalog and cart parity scenarios.
module ResourcesCommerceCatalogScenarios
  def room_type_flow
    action('create_unauth', 'create')
    action('create_nonadmin', 'create', actor: :owner)
    action('create_bad', 'create', actor: :admin, body: { propertyId: 'p1' })
    id = create_room_type.fetch('id')
    action('list_active', 'list', query: { propertyId: 'prop-1', activeOnly: 'true' })
    action('read_ok', 'read', params: { id: })
    action('update_bad_cap', 'update', actor: :admin, params: { id: }, body: { capacity: 0 })
    action('del_nonadmin', 'del', actor: :owner, params: { id: })
    action('del_ok', 'del', actor: :admin, params: { id: })
    action('del_404', 'del', actor: :admin, params: { id: })
  end

  def create_room_type
    action('create_ok1', 'create', actor: :admin,
                                   body: { propertyId: 'prop-1', name: 'Deluxe King', description: 'Ocean view',
                                           capacity: 2, baseRateCents: 25_000, currency: 'USD', totalUnits: 10,
                                           amenities: %w[wifi pool] })
  end

  def product_flow
    action('create_nonadmin', 'create', actor: :owner, body: { name: 'Widget', price: 100 })
    action('create_bad_price', 'create', actor: :admin, body: { name: 'Widget', price: -10 })
    product = action('create_p1', 'create', actor: :admin,
                                            body: { name: '  Pro Widget ', price: 1999, sku: 'W-1', inventory: 50,
                                                    status: 'active' })
    action('create_p2_dup_slug', 'create', actor: :admin,
                                           body: { name: 'Pro Widget', price: 2999, status: 'draft' })
    product_variant_flow(product.fetch('id'))
  end

  def product_variant_flow(id)
    action('read_ok', 'read', params: { id: })
    action('update_ok', 'update', actor: :admin, params: { id: }, body: { price: 2499, inventory: 40 })
    action('variant_nonadmin', 'createVariant', actor: :owner, params: { id: }, body: { name: 'Large' })
    action('variant_v1', 'createVariant', actor: :admin, params: { id: },
                                          body: { name: 'Large', sku: 'W-1-L', price: 2999, inventory: 10 })
    action('del_ok', 'del', actor: :admin, params: { id: })
    action('read_after_del', 'read', params: { id: })
  end

  def cart_flow
    action('unauth_get', 'getCart')
    action('summary_empty', 'getCartSummary', actor: :owner)
    item_id = cart_seed_items
    action('add_variant', 'addItem', actor: :owner,
                                     body: { productId: 'p1', variantId: 'xl', name: 'Shirt XL', price: 12.5,
                                             quantity: 1 })
    cart_update_flow(item_id)
  end

  def cart_seed_items
    item = { productId: 'p1', name: 'Shirt', price: 19.995, quantity: 2, metadata: { color: 'blue' } }
    cart = action('add_item1', 'addItem', actor: :owner, body: item)
    action('add_merge', 'addItem', actor: :owner, body: item.except(:metadata).merge(price: 99, quantity: 3))
    item_id = cart.fetch('items').first.fetch('id')
    Molecule::Database.query('UPDATE cart_items SET "createdAt" = $1 WHERE id = $2',
                             ['2026-01-01T00:00:01.000Z', item_id])
    item_id
  end

  def cart_update_flow(item_id)
    params = { itemId: item_id }
    action('update_qty_other_user', 'updateQuantity', actor: :other, params:, body: { quantity: 2 })
    action('update_qty_ok', 'updateQuantity', actor: :owner, params:, body: { quantity: 4 })
    cart_coupon_flow
    action('remove_item', 'removeItem', actor: :owner, params:)
    action('clear_cart', 'clearCart', actor: :owner)
    action('get_after_clear', 'getCart', actor: :owner)
  end

  def cart_coupon_flow
    action('coupon_inactive', 'applyCoupon', actor: :owner, body: { code: 'DEAD' })
    action('coupon_pct', 'applyCoupon', actor: :owner, body: { code: 'SAVE15' })
    action('summary_with_coupon', 'getCartSummary', actor: :owner)
    action('coupon_fixed', 'applyCoupon', actor: :owner, body: { code: 'FLAT10' })
    action('remove_coupon', 'removeCoupon', actor: :owner)
  end

  def seed_coupons
    [['SAVE15', 'percentage', 15, true], ['FLAT10', 'fixed', 10, true], ['DEAD', 'percentage', 50, false]].each do |row|
      fields = %w[code type value active].zip(row).to_h
      Molecule::Database.create('coupons', fields)
    end
  end
end

# Stock, order and invoice parity scenarios.
module ResourcesCommerceTransactionScenarios
  def inventory_flow
    params = { productId: 'p1' }
    action('unauth_stock', 'getStock', params:)
    action('nonadmin_update', 'updateStock', actor: :owner, params:, body: { type: 'set', quantity: 20 })
    action('set_20', 'updateStock', actor: :admin, params:, body: { type: 'set', quantity: 20, reason: 'initial' })
    action('add_5', 'updateStock', actor: :admin, params:, body: { type: 'add', quantity: 5 })
    action('remove_10', 'updateStock', actor: :admin, params:, body: { type: 'remove', quantity: 10 })
    inventory_reservation_flow(params)
  end

  def inventory_reservation_flow(params)
    action('reserve_over', 'reserve', actor: :owner, params:, body: { quantity: 100, orderId: 'o1' })
    reserved = action('reserve_ok', 'reserve', actor: :owner, params:, body: { quantity: 10, orderId: 'o1' })
    action('remove_below_res', 'updateStock', actor: :admin, params:, body: { type: 'remove', quantity: 8 })
    reservation = { reservationId: reserved.fetch('id') }
    action('release_other_403', 'release', actor: :other, params: reservation)
    action('release_owner_204', 'release', actor: :owner, params: reservation)
    action('release_404', 'release', actor: :owner, params: reservation)
    second = invoke('reserve', actor: :owner, params:, body: { quantity: 4, orderId: 'o2' }).body
    action('confirm_admin', 'confirm', actor: :admin, params: { reservationId: second.fetch('id') })
    action('stock_after_confirm', 'getStock', actor: :owner, params:)
  end

  def order_flow
    action('unauth', 'create')
    action('empty_items', 'create', actor: :owner, body: { items: [] })
    order = action('create_o1', 'create', actor: :owner, body: order_body)
    params = { id: order.fetch('id') }
    action('read_owner', 'read', actor: :owner, params:)
    action('read_other_403', 'read', actor: :other, params:)
    action('status_no_merchant_403', 'updateStatus', actor: :owner, params:, body: { status: 'confirmed' })
    action('cancel_buyer_ok', 'cancel', actor: :owner, params:, body: { reason: 'changed mind' })
    action('history_o1', 'getHistory', actor: :owner, params:)
  end

  def order_body
    { items: [{ productId: 'p1', name: 'Book', price: 15.5, quantity: 2 },
              { productId: 'p2', name: 'Pen', price: 2.25, quantity: 4 }],
      discount: 5, tax: 2.5, shipping: 4.5,
      shippingAddress: { line1: '1 Main', city: 'NYC', postalCode: '10001', country: 'US' }, notes: 'Leave at door' }
  end

  def invoice_flow
    route('unauth_list', 'GET', '/')
    route('create_invalid', 'POST', '/', actor: :owner, body: { client_id: '', items: [] })
    invoice = route('create_ok1', 'POST', '/', actor: :owner, body: invoice_body)
    path = "/#{invoice.fetch('id')}"
    route('read_other_404', 'GET', path, actor: :other)
    route('update_sent', 'PUT', path, actor: :owner, body: { status: 'sent', tax_rate: 10 })
    route('pay_bad', 'POST', "#{path}/payment", actor: :owner, body: { amount: 0 })
    route('pay_partial', 'POST', "#{path}/payment", actor: :owner, body: { amount: 1000 })
    route('pay_full', 'POST', "#{path}/payment", actor: :owner, body: { amount: 1750 })
  end

  def invoice_body
    { client_id: 'acme', items: [{ description: 'Consulting', quantity: 10, unit_price: 250 }],
      tax_rate: 8.5, due_date: '2026-12-31', notes: 'Net 30' }
  end
end

# Injected provider for saved payment methods.
class ResourcesCommercePaymentProvider
  attr_reader :detached

  def initialize = @detached = []

  def create_setup_intent(options)
    { id: 'seti_1', clientSecret: 'seti_1_secret', customerId: options[:customerId] || 'cus_u1' }
  end

  def get_payment_method(id)
    brand, last_four, month, year = id == 'pm_1' ? ['visa', '4242', 12, 2030] : ['mastercard', '5555', 6, 2029]
    { id:, customerId: 'cus_u1', brand:, last4: last_four, expMonth: month, expYear: year }
  end

  def detach_payment_method?(id)
    @detached << id
    true
  end

  alias detach_payment_method detach_payment_method?
end

# Payment record and saved-method parity scenarios.
module ResourcesCommercePaymentScenarios
  def payment_flow(service)
    data = { userId: ResourcesCommerceParitySupport::U1, platformKey: 'stripe', transactionId: 'tx_100',
             productId: 'prod_pro', data: { customerId: 'cus_abc' }, receipt: 'rcpt_1' }
    service.store(data)
    error = assert_raises(ResourcesCommerceParitySupport::C::Payment::PaymentRecordConflictError) do
      service.store(data.merge(userId: ResourcesCommerceParitySupport::U2))
    end
    compare('conflict', { name: error.class.name.split('::').last, message: error.message,
                          platformKey: error.platform_key, transactionId: error.transaction_id })
    payment_lookup_flow(service, data.fetch(:userId))
  end

  def payment_lookup_flow(service, user)
    compare('find_tx', service.find_by_transaction('stripe', 'tx_100'))
    compare('find_customer', service.find_by_customer_data('stripe', 'customerId', 'cus_abc'))
    compare('find_user', service.find_by_user_id(user, 'stripe'))
    service.delete_by_user_id(user)
    compare('after_delete', service.find_by_user_id(user, 'stripe'))
  end

  def payment_method_flow(service, provider)
    action('no_provider', 'createSetupIntent', actor: :owner)
    Molecule::Bond.bond('payments', 'stripe', provider)
    action('unauth_list', 'listPaymentMethods')
    action('setup_intent_1', 'createSetupIntent', actor: :owner)
    action('setup_intent_2', 'createSetupIntent', actor: :owner)
    user = ResourcesCommerceParitySupport::U1
    first = service.attach_payment_method(user, 'pm_1')
    second = service.attach_payment_method(user, 'pm_2')
    assert_equal first.fetch('id'), service.attach_payment_method(user, 'pm_1').fetch('id')
    payment_method_mutations(first.fetch('id'), second.fetch('id'), provider)
  end

  def payment_method_mutations(first, second, provider)
    action('set_default_other', 'setDefaultPaymentMethod', actor: :other, params: { id: second })
    action('set_default_ok', 'setDefaultPaymentMethod', actor: :owner, params: { id: second })
    action('delete_other', 'deletePaymentMethod', actor: :other, params: { id: first })
    action('delete_ok', 'deletePaymentMethod', actor: :owner, params: { id: first })
    compare('detached', provider.detached)
    action('list_after_del', 'listPaymentMethods', actor: :owner)
  end
end

# Ruby versus published npm parity for commerce resources.
class ResourcesCommerceTest < Minitest::Test
  include ResourcesCommerceParitySupport
  include ResourcesCommerceCatalogScenarios
  include ResourcesCommerceTransactionScenarios
  include ResourcesCommercePaymentScenarios

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/resources_commerce.mjs'))
  raise 'Published commerce resource reference unavailable' unless status.success?

  REF = JSON.parse(output)

  def setup
    @pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = @pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(@pool)
    @ref_ids = {}
    @ruby_ids = {}
  end

  def teardown
    @pool.close
    Molecule::Bond.reset
  end

  def test_room_type
    prepare_commerce('room_type', C::RoomType)
    room_type_flow
  end

  def test_product
    prepare_commerce('product', C::Product)
    product_flow
  end

  def test_cart
    prepare_commerce('cart', C::Cart)
    seed_coupons
    cart_flow
  end

  def test_inventory
    prepare_commerce('inventory', C::Inventory)
    inventory_flow
  end

  def test_order
    prepare_commerce('order', C::Order)
    order_flow
  end

  def test_invoice
    prepare_commerce('invoice', C::Invoice, router: C::Invoice.create_invoice_router)
    invoice_flow
  end

  def test_payment
    prepare_commerce('payment', C::Payment)
    payment_flow(C::Payment.record_service)
  end

  def test_payment_method
    prepare_commerce('payment_method', C::PaymentMethod)
    payment_method_flow(C::PaymentMethod::Service, ResourcesCommercePaymentProvider.new)
  end
end
