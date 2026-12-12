# frozen_string_literal: true

require_relative '../router'

module Molecule
  module Resources
    module Commerce
      module RoomType
        ROOM_TYPE_PERMISSION_ACTION = 'manage'
        ROOM_TYPE_PERMISSION_RESOURCE = 'roomType'
        ROOM_TYPE_ADMIN_PERMISSION = "#{ROOM_TYPE_PERMISSION_RESOURCE}:#{ROOM_TYPE_PERMISSION_ACTION}".freeze

        # Fail-closed admin authorizers for room-type mutations.
        module Authorizers
          module_function

          def room_type_admin?(res)
            AdminAuth.admin?(res, action: ROOM_TYPE_PERMISSION_ACTION, resource: ROOM_TYPE_PERMISSION_RESOURCE)
          end

          alias is_room_type_admin room_type_admin?

          def require_admin
            lambda do |_req, res, nxt|
              unless Support.session_user_id(res)
                return nxt.call(I18n.t('roomType.error.unauthorized',
                                       default: 'Unauthorized'))
              end
              return nxt.call if room_type_admin?(res)

              nxt.call(I18n.t('roomType.error.forbidden', default: 'Admin access required to manage room types'))
            end
          end

          def assert_admin?(res)
            unless Support.session_user_id(res)
              Support.send_error(res, 401, 'roomType.error.unauthorized', 'Unauthorized')
              return false
            end
            return true if room_type_admin?(res)

            Support.send_error(res, 403, 'roomType.error.forbidden', 'Admin access required to manage room types')
            false
          end
        end
      end
    end
  end
end
