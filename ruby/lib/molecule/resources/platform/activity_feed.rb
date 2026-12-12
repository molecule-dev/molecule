# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Validation and DataStore service for @molecule/api-resource-activity-feed.
      module ActivityFeedService
        ACTIVITIES_TABLE = 'activities'
        SEEN_STATUS_TABLE = 'activity_seen_status'
        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "activities" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "actorId" VARCHAR(255) NOT NULL,
            "action" VARCHAR(255) NOT NULL,
            "resourceType" VARCHAR(255) NOT NULL,
            "resourceId" VARCHAR(255) NOT NULL,
            "metadata" JSONB,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "idx_activities_createdAt" ON "activities" ("createdAt" DESC);
          CREATE INDEX IF NOT EXISTS "idx_activities_resource" ON "activities" ("resourceType", "resourceId", "createdAt" DESC);
          CREATE INDEX IF NOT EXISTS "idx_activities_actor" ON "activities" ("actorId");
          CREATE TABLE IF NOT EXISTS "activity_seen_status" (
            "userId" VARCHAR(255) PRIMARY KEY NOT NULL,
            "lastSeenActivityId" UUID NOT NULL,
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
        SQL

        module_function

        def validate_create_activity(input)
          err = Validation.check_object(input)
          return { ok: false, error: err } if err

          issues = []
          map = input.transform_keys(&:to_s)
          data = extract_activity_fields(map, issues)
          Validation.finish(issues, data)
        end

        def extract_activity_fields(map, issues)
          data = {
            'action' => Validation.string_field(map, 'action', issues, min: 1, max: 255),
            'resourceType' => Validation.string_field(map, 'resourceType', issues, min: 1, max: 255),
            'resourceId' => Validation.string_field(map, 'resourceId', issues, min: 1, max: 255)
          }
          metadata = Validation.optional_record(map, 'metadata', issues)
          data['metadata'] = metadata if map.key?('metadata')
          data
        end

        def validate_mark_seen(input)
          err = Validation.check_object(input)
          return { ok: false, error: err } if err

          issues = []
          up_to_id = Validation.string_field(input.transform_keys(&:to_s), 'upToId', issues, min: 1, max: 255)
          Validation.finish(issues, { 'upToId' => up_to_id })
        end

        def log_activity(actor_id, data)
          attrs = data.transform_keys(&:to_s)
          row = Store.create(
            ACTIVITIES_TABLE,
            actorId: actor_id, action: attrs['action'],
            resourceType: attrs['resourceType'], resourceId: attrs['resourceId'],
            metadata: attrs.fetch('metadata', nil)
          )[:data]
          HttpHelpers.stringify_row(row)
        end

        def get_feed(_user_id, options = {})
          opts = options.transform_keys(&:to_sym)
          where = feed_where(opts)
          paginated_activities(where, opts.fetch(:limit, 20), opts.fetch(:offset, 0))
        end

        def get_timeline(resource_type, resource_id, options = {})
          opts = options.transform_keys(&:to_sym)
          where = [{ field: 'resourceType', operator: '=', value: resource_type },
                   { field: 'resourceId', operator: '=', value: resource_id }]
          paginated_activities(where, opts.fetch(:limit, 20), opts.fetch(:offset, 0))
        end

        def mark_seen(user_id, up_to_id)
          where = [{ field: 'userId', operator: '=', value: user_id }]
          existing = Store.find_many(SEEN_STATUS_TABLE, where:, limit: 1)
          now = HttpHelpers.iso_now
          if existing.empty?
            Store.create(SEEN_STATUS_TABLE, userId: user_id, lastSeenActivityId: up_to_id, updatedAt: now)
          else
            Store.update_many(SEEN_STATUS_TABLE, where, lastSeenActivityId: up_to_id, updatedAt: now)
          end
          nil
        end

        def get_unseen_count(user_id)
          status = Store.find_many(SEEN_STATUS_TABLE,
                                   where: [{ field: 'userId', operator: '=', value: user_id }], limit: 1).first
          return Store.count(ACTIVITIES_TABLE, []) unless status

          last = Store.find_by_id(ACTIVITIES_TABLE, status['lastSeenActivityId'])
          return Store.count(ACTIVITIES_TABLE, []) unless last

          Store.count(ACTIVITIES_TABLE, [{ field: 'createdAt', operator: '>', value: last['createdAt'] }])
        end

        def feed_where(opts)
          where = []
          where << { field: 'resourceType', operator: '=', value: opts[:resourceType] } unless opts[:resourceType].nil?
          where << { field: 'action', operator: '=', value: opts[:action] } unless opts[:action].nil?
          where
        end

        def paginated_activities(where, limit, offset)
          rows = Store.find_many(ACTIVITIES_TABLE, where:, orderBy: [{ field: 'createdAt', direction: 'desc' }],
                                                   limit:, offset:)
          total = Store.count(ACTIVITIES_TABLE, where)
          { 'data' => rows.map { |r| HttpHelpers.stringify_row(r) }, 'total' => total, 'limit' => limit,
            'offset' => offset }
        end
      end

      # Port of @molecule/api-resource-activity-feed HTTP handlers and declarative routes.
      module ActivityFeed
        SCHEMA_SQL = ActivityFeedService::SCHEMA_SQL
        ROUTES = [
          { method: 'post', path: '/activities', handler: 'logActivity', middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/activities/feed', handler: 'feed', middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/activities/unseen', handler: 'unseen', middlewares: ['authenticate'] }.freeze,
          { method: 'post', path: '/activities/seen', handler: 'markSeen', middlewares: ['authenticate'] }.freeze,
          { method: 'get', path: '/activities/:resourceType/:resourceId', handler: 'timeline' }.freeze
        ].freeze

        class << self
          %i[validate_create_activity validate_mark_seen log_activity get_feed get_timeline mark_seen
             get_unseen_count].each do |op|
            define_method(op) { |*args, **kwargs| ActivityFeedService.public_send(op, *args, **kwargs) }
          end

          def log(req, res)
            user_id = HttpHelpers.session_user_id(res)
            return HttpHelpers.unauthorized_json(res) unless user_id

            parsed = validate_create_activity(req.body)
            return validation_error(res, parsed[:error]) unless parsed[:ok]

            res.status(201).json(log_activity(user_id, parsed[:data]))
          rescue StandardError
            HttpHelpers.error_json(res, 500, 'activityFeed.error.logFailed', 'Failed to log activity')
          end

          def feed(req, res)
            user_id = HttpHelpers.session_user_id(res)
            return HttpHelpers.unauthorized_json(res) unless user_id

            res.json(get_feed(user_id, feed_query_options(req.query)))
          rescue StandardError
            HttpHelpers.error_json(res, 500, 'activityFeed.error.feedFailed', 'Failed to get activity feed')
          end

          def unseen(_req, res)
            user_id = HttpHelpers.session_user_id(res)
            return HttpHelpers.unauthorized_json(res) unless user_id

            res.json({ 'count' => get_unseen_count(user_id) })
          rescue StandardError
            HttpHelpers.error_json(res, 500, 'activityFeed.error.unseenFailed', 'Failed to get unseen count')
          end

          def seen(req, res)
            user_id = HttpHelpers.session_user_id(res)
            return HttpHelpers.unauthorized_json(res) unless user_id

            parsed = validate_mark_seen(req.body)
            return validation_error(res, parsed[:error]) unless parsed[:ok]

            mark_seen(user_id, parsed[:data]['upToId'])
            res.status(204).end_response
          rescue StandardError => e
            handle_seen_error(res, e)
          end

          def timeline(req, res)
            return timeline_unauthorized(res) unless HttpHelpers.session_user_id(res)

            resource_type = req.params['resourceType']
            resource_id = req.params['resourceId']
            return missing_resource(res) unless present?(resource_type) && present?(resource_id)

            res.json(get_timeline(resource_type, resource_id, pagination_options(req.query)))
          rescue StandardError
            HttpHelpers.error_json(res, 500, 'activityFeed.error.timelineFailed', 'Failed to get timeline')
          end

          def request_handler_map
            { 'logActivity' => method(:log), 'feed' => method(:feed), 'unseen' => method(:unseen),
              'markSeen' => method(:seen), 'timeline' => method(:timeline) }
          end

          private

          def present?(val) = val.is_a?(String) && !val.empty?

          def validation_error(res, message)
            res.status(400).json({ 'error' => message, 'errorKey' => 'activityFeed.error.validationFailed' })
          end

          def timeline_unauthorized(res)
            HttpHelpers.unauthorized_json(res, key: 'auth.unauthorized', fallback: 'Unauthorized')
          end

          def missing_resource(res)
            HttpHelpers.error_json(res, 400, 'activityFeed.error.missingResource',
                                   'Resource type and ID are required')
          end

          def pagination_options(query)
            { limit: HttpHelpers.parse_limit(query['limit']), offset: HttpHelpers.parse_offset(query['offset']) }
          end

          def feed_query_options(query)
            opts = pagination_options(query)
            opts[:resourceType] = query['resourceType'] if query.key?('resourceType') && !query['resourceType'].nil?
            opts[:action] = query['action'] if query.key?('action') && !query['action'].nil?
            opts
          end

          def handle_seen_error(res, error)
            if error.message.to_s.match?(/invalid input syntax for type uuid/i)
              return validation_error(res, 'Invalid activity ID')
            end

            HttpHelpers.error_json(res, 500, 'activityFeed.error.markSeenFailed', 'Failed to mark activities as seen')
          end
        end
      end
    end
  end
end
