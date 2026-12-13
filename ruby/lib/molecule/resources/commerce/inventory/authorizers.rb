# frozen_string_literal: true

require_relative '../router'

module Molecule
  module Resources
    module Commerce
      module Inventory
        INVENTORY_PERMISSION_ACTION = 'manage'
        INVENTORY_PERMISSION_RESOURCE = 'inventory'
        INVENTORY_ADMIN_PERMISSION = "#{INVENTORY_PERMISSION_RESOURCE}:#{INVENTORY_PERMISSION_ACTION}".freeze

        # Fail-closed session-claim authorizers for inventory mutations and reservations.
        module Authorizers
          module_function

          def inventory_session(res) = Support.session_from(res)

          def inventory_admin?(res)
            AdminAuth.admin?(res, action: INVENTORY_PERMISSION_ACTION, resource: INVENTORY_PERMISSION_RESOURCE,
                                  check_permissions: false)
          end

          alias is_inventory_admin inventory_admin?

          def assert_inventory_admin?(res)
            unless Support.session_user_id(res)
              Support.send_unauthorized(res)
              return false
            end
            return true if inventory_admin?(res)

            Support.send_error(res, 403, 'inventory.error.forbidden', 'Admin access required to manage inventory')
            false
          end

          alias assert_inventory_admin assert_inventory_admin?

          def assert_reservation_actor?(res, reservation_user_id)
            uid = Support.session_user_id(res)
            unless uid
              Support.send_unauthorized(res)
              return false
            end
            return true if inventory_admin?(res) || (!reservation_user_id.nil? && reservation_user_id == uid)

            Support.send_error(res, 403, 'inventory.error.reservationForbidden',
                               'You do not have permission to modify this reservation')
            false
          end

          alias assert_reservation_actor assert_reservation_actor?

          def require_inventory_admin
            lambda do |_req, res, nxt|
              unless Support.session_user_id(res)
                return nxt.call(I18n.t('resource.error.unauthorized',
                                       default: 'Unauthorized.'))
              end
              return nxt.call if inventory_admin?(res)

              nxt.call(I18n.t('inventory.error.forbidden', default: 'Admin access required to manage inventory'))
            end
          end
        end
      end
    end
  end
end
