# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Query parsing, JSON serialization, and DDL helpers for @molecule/api-resource-notification.
      module NotificationHelpers
        MAX_LIST_LIMIT = 500
        FALSY_QUERY = [nil, '', false, 0].freeze
        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "notifications" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "user_id" UUID NOT NULL,
            "type" TEXT NOT NULL,
            "title" TEXT NOT NULL,
            "body" TEXT NOT NULL,
            "read" BOOLEAN NOT NULL DEFAULT false,
            "data" JSONB,
            "channels" JSONB,
            "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "notifications_user_id_idx" ON "notifications" ("user_id");
          CREATE INDEX IF NOT EXISTS "notifications_user_id_read_idx" ON "notifications" ("user_id", "read");
          CREATE TABLE IF NOT EXISTS "notification_preferences" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "user_id" UUID NOT NULL UNIQUE,
            "email" BOOLEAN NOT NULL DEFAULT true,
            "push" BOOLEAN NOT NULL DEFAULT true,
            "sms" BOOLEAN NOT NULL DEFAULT false,
            "channels" JSONB,
            "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        SQL

        module_function

        def build_query(query)
          opts = { limit: to_limit(query['limit']), offset: to_offset(query['offset']) }.compact
          opts[:read] = (query['read'] == 'true') if query.key?('read') && !query['read'].nil?
          opts[:type] = query['type'].to_s if present_query?(query['type'])
          opts
        end

        def to_limit(raw) = parse_number(raw)&.truncate&.clamp(1, MAX_LIST_LIMIT)
        def to_offset(raw) = parse_number(raw)&.then { |n| [0, n.truncate].max }

        def parse_number(raw)
          return nil if FALSY_QUERY.include?(raw)

          num = Float(raw, exception: false)
          num if num&.finite?
        end

        def present_query?(raw) = !raw.nil? && raw != '' && raw != false

        def serialize_value(val)
          case val
          when Time then val.getutc.iso8601(3)
          when Array then val.map { |item| serialize_value(item) }
          when Hash then val.to_h { |k, v| [k.to_s, serialize_value(v)] }
          else val
          end
        end
      end

      # Port of @molecule/api-resource-notification: HTTP handlers over @molecule/api-notification-center.
      module Notification
        MAX_LIST_LIMIT = NotificationHelpers::MAX_LIST_LIMIT
        SCHEMA_SQL = NotificationHelpers::SCHEMA_SQL
        ROUTES = [
          { method: 'get', path: '/notifications', handler: 'list' }.freeze,
          { method: 'get', path: '/notifications/unread-count', handler: 'unreadCount' }.freeze,
          { method: 'get', path: '/notifications/preferences', handler: 'getPreferences' }.freeze,
          { method: 'post', path: '/notifications/:id/read', handler: 'markRead' }.freeze,
          { method: 'post', path: '/notifications/read-all', handler: 'markAllRead' }.freeze,
          { method: 'put', path: '/notifications/preferences', handler: 'updatePreferences' }.freeze,
          { method: 'delete', path: '/notifications/:id', handler: 'del' }.freeze
        ].freeze

        class << self
          def get_session_user_id(res) = HttpHelpers.session_user_id(res)

          def list(req, res)
            user_id = get_session_user_id(res)
            return unauthorized(res) unless user_id

            result = center.get_all(user_id, NotificationHelpers.build_query(req.query))
            res.json(NotificationHelpers.serialize_value(result))
          end

          def unread_count(_req, res)
            user_id = get_session_user_id(res)
            return unauthorized(res) unless user_id

            res.json({ 'count' => center.get_unread_count(user_id) })
          end

          def mark_read_handler(req, res)
            user_id = get_session_user_id(res)
            return unauthorized(res) unless user_id
            return not_found(res) unless center.mark_read(user_id, req.params['id'])

            res.status(204).end_response
          end

          def mark_all_read_handler(_req, res)
            user_id = get_session_user_id(res)
            return unauthorized(res) unless user_id

            center.mark_all_read(user_id)
            res.status(204).end_response
          end

          def del(req, res)
            user_id = get_session_user_id(res)
            return unauthorized(res) unless user_id
            return not_found(res) unless center.delete(user_id, req.params['id'])

            res.status(204).end_response
          end

          def get_preferences_handler(_req, res)
            user_id = get_session_user_id(res)
            return unauthorized(res) unless user_id

            res.json(NotificationHelpers.serialize_value(center.get_preferences(user_id)))
          end

          def update_preferences_handler(req, res)
            user_id = get_session_user_id(res)
            return unauthorized(res) unless user_id

            body = req.body.is_a?(Hash) ? req.body.transform_keys(&:to_sym) : {}
            center.set_preferences(user_id, body)
            res.status(204).end_response
          end

          def request_handler_map
            { 'list' => method(:list), 'unreadCount' => method(:unread_count),
              'markRead' => method(:mark_read_handler), 'markAllRead' => method(:mark_all_read_handler),
              'del' => method(:del), 'getPreferences' => method(:get_preferences_handler),
              'updatePreferences' => method(:update_preferences_handler) }
          end

          private

          def center = Bond.require('notification-center')

          def unauthorized(res) = res.status(401).json({ 'error' => 'Unauthorized' })
          def not_found(res) = res.status(404).json({ 'error' => 'Not Found' })
        end
      end
    end
  end
end
