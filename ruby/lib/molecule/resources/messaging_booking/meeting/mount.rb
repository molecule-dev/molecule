# frozen_string_literal: true

require_relative '../router'
require_relative 'service'
require_relative 'validation'

module Molecule
  module Resources
    module MessagingBooking
      module Meeting
        # Express-style meeting and action-item route mounting.
        module Mount
          module_function

          def routes(router, prefix:)
            root = prefix.empty? ? '/' : prefix
            id_path = "#{prefix}/:id"
            router.get(root, authenticated(:list))
            router.post(root, Validator.validate_body(&Validation.method(:parse_meeting)), authenticated(:create))
            router.get(id_path, authenticated(:read))
            router.put(id_path, Validator.validate_body { |raw| Validation.parse_meeting(raw, update: true) },
                       authenticated(:update))
            router.delete(id_path, authenticated(:delete))
            mount_action_items(router, "#{id_path}/action-items")
            router
          end

          def mount_action_items(router, path)
            router.get(path, authenticated(:list_items))
            router.post(path, Validator.validate_body(&Validation.method(:parse_action_item)),
                        authenticated(:create_item))
            router.put("#{path}/:itemId", Validator.validate_body do |raw|
              Validation.parse_action_item(raw, update: true)
            end,
                       authenticated(:update_item))
            router.delete("#{path}/:itemId", authenticated(:delete_item))
          end

          def authenticated(action)
            lambda do |req, res|
              owner = Support.require_user(res)
              public_send(action, req, res, owner) if owner
            end
          end

          def valid_id(req, key = 'id')
            id = req.param(key)
            id if DateSupport.guid?(id)
          end

          def list(req, res, owner)
            query = req.query.select { |_key, value| value.is_a?(String) }
            res.json(Service.list_meetings_for_owner(owner,
                                                     **query.slice('status', 'page', 'limit').transform_keys(&:to_sym)))
          end

          def create(req, res, owner) = res.status(201).json(Service.create_meeting_for_owner(owner, req.body))

          def read(req, res, owner)
            id = valid_id(req)
            row = id && Service.get_meeting_for_owner(id, owner)
            row ? res.json(row) : not_found(res)
          end

          def update(req, res, owner)
            id = valid_id(req)
            row = id && Service.update_meeting_for_owner(id, owner, req.body)
            row ? res.json(row) : not_found(res)
          end

          def delete(req, res, owner)
            id = valid_id(req)
            id && Service.delete_meeting_for_owner(id, owner) ? res.status(204).finish : not_found(res)
          end

          def list_items(req, res, owner)
            id = valid_id(req)
            rows = id && ActionItems.list_action_items(id, owner)
            rows ? res.json(rows) : not_found(res)
          end

          def create_item(req, res, owner)
            id = valid_id(req)
            row = id && ActionItems.create_action_item(id, owner, req.body)
            row ? res.status(201).json(row) : not_found(res)
          end

          def update_item(req, res, owner)
            id = valid_id(req)
            item = valid_id(req, 'itemId')
            row = id && item && ActionItems.update_action_item(item, id, owner, req.body)
            row ? res.json(row) : item_not_found(res)
          end

          def delete_item(req, res, owner)
            id = valid_id(req)
            item = valid_id(req, 'itemId')
            deleted = id && item && ActionItems.delete_action_item(item, id, owner)
            deleted ? res.status(204).finish : item_not_found(res)
          end

          def not_found(res)
            res.status(404).json({ 'error' => I18n.t('meeting.notFound', default: 'Meeting not found') })
          end

          def item_not_found(res)
            res.status(404).json({ 'error' => I18n.t('actionItem.notFound', default: 'Action item not found') })
          end
        end
      end
    end
  end
end
