# frozen_string_literal: true

require_relative '../router'
require_relative 'service'
require_relative 'validation'

module Molecule
  module Resources
    module MessagingBooking
      module EventType
        # Public availability and authenticated catalog routes.
        module Mount
          module_function

          def routes(router, prefix:)
            router.get("#{prefix}/by-slug/:slug", method(:public_read))
            date_query = Validator.validate_query(&Validation.method(:parse_date))
            router.get("#{prefix}/by-slug/:slug/availability", date_query, method(:availability))
            mount_rules(router, prefix)
            mount_catalog(router, prefix)
            router
          end

          def mount_rules(router, prefix)
            path = "#{prefix}/availability/rules"
            router.get(path, method(:list_rules))
            router.put(path, Validator.validate_body(&Validation.method(:parse_rules)), method(:replace_rules))
          end

          def mount_catalog(router, prefix)
            root = prefix.empty? ? '/' : prefix
            id_path = "#{prefix}/:id"
            router.get(root, method(:list))
            router.post(root, Validator.validate_body(&Validation.method(:parse_event_type)), method(:create))
            router.get(id_path, method(:read))
            router.put(id_path, Validator.validate_body { |raw| Validation.parse_event_type(raw, required: false) },
                       method(:update))
            router.delete(id_path, method(:delete))
          end

          def public_read(req, res)
            event = Service.get_event_type_by_slug(req.param('slug'))
            event ? res.json({ 'eventType' => event }) : not_found(res)
          end

          def availability(req, res)
            event = Service.get_event_type_by_slug(req.param('slug'))
            return not_found(res) unless event

            duration, before, after = event.values_at('duration_minutes', 'buffer_before_minutes',
                                                      'buffer_after_minutes')
            rules = Service.list_availability_rules_for_user(event['owner_id'])
            slots = Slots.generate_slots(date: req.query['date'], duration_minutes: duration, rules:,
                                         buffer_before_minutes: before, buffer_after_minutes: after)
            res.json({ 'slots' => slots, 'duration_minutes' => duration })
          end

          def list_rules(_req, res)
            owner = Support.require_user(res)
            res.json(Service.list_availability_rules_for_user(owner)) if owner
          end

          def replace_rules(req, res)
            owner = Support.require_user(res)
            res.json(Service.set_availability_rules_for_user(owner, req.body)) if owner
          end

          def list(_req, res)
            owner = Support.require_user(res)
            res.json(Service.list_event_types_for_owner(owner, include_inactive: true)) if owner
          end

          def create(req, res)
            owner = Support.require_user(res)
            res.status(201).json(Service.create_event_type_for_owner(owner, req.body)) if owner
          rescue StandardError => e
            slug_conflict(res, e)
          end

          def read(req, res)
            owner = Support.require_user(res)
            return unless owner

            event = Service.get_event_type_for_owner(req.param, owner)
            event ? res.json(event) : not_found(res)
          end

          def update(req, res)
            owner = Support.require_user(res)
            return unless owner

            event = Service.update_event_type_for_owner(req.param, owner, req.body)
            event ? res.json(event) : not_found(res)
          rescue StandardError => e
            slug_conflict(res, e)
          end

          def delete(req, res)
            owner = Support.require_user(res)
            return unless owner

            Service.delete_event_type_for_owner(req.param, owner) ? res.status(204).finish : not_found(res)
          end

          def not_found(res)
            res.status(404).json({ 'error' => I18n.t('eventType.notFound', default: 'Event type not found') })
          end

          def slug_conflict(res, error)
            raise error unless Support.unique_violation?(error)

            res.status(409).json({ 'error' => 'An event type with this slug already exists' })
          end
        end
      end
    end
  end
end
