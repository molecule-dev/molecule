# frozen_string_literal: true

require_relative '../router'

module Molecule
  module Resources
    module Commerce
      module Product
        PRODUCT_PERMISSION_ACTION = 'manage'
        PRODUCT_PERMISSION_RESOURCE = 'product'
        PRODUCT_ADMIN_PERMISSION = "#{PRODUCT_PERMISSION_RESOURCE}:#{PRODUCT_PERMISSION_ACTION}".freeze
        MAX_SAFE_INT = 9_007_199_254_740_991
        MAX_INT32 = 2_147_483_647

        # Fail-closed admin authorizers and price normalization for products.
        module Authorizers
          module_function

          def product_admin?(res)
            AdminAuth.admin?(res, action: PRODUCT_PERMISSION_ACTION, resource: PRODUCT_PERMISSION_RESOURCE)
          end

          alias is_product_admin product_admin?

          def require_admin
            lambda do |_req, res, nxt|
              unless Support.session_user_id(res)
                return nxt.call(I18n.t('resource.error.unauthorized',
                                       default: 'Unauthorized.'))
              end
              return nxt.call if product_admin?(res)

              nxt.call(I18n.t('product.error.forbidden', default: 'Admin access required to manage products'))
            end
          end

          def assert_admin?(res)
            unless Support.session_user_id(res)
              Support.send_unauthorized(res)
              return false
            end
            return true if product_admin?(res)

            Support.send_error(res, 403, 'product.error.forbidden', 'Admin access required to manage products')
            false
          end

          def normalize_price(row)
            return row unless row.is_a?(Hash) && row['price'].is_a?(String)

            row.merge('price' => Support.js_num(row['price']))
          end

          def valid_price?(val)
            val.is_a?(Numeric) && val.finite? && val == val.to_i && val >= 0 && val <= MAX_SAFE_INT
          end

          def valid_inventory?(val)
            return true if val.nil?

            val.is_a?(Numeric) && val.finite? && val == val.to_i && val >= 0 && val <= MAX_INT32
          end
        end
      end
    end
  end
end
