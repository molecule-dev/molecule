# frozen_string_literal: true

require_relative '../../../utilities/slug'
require_relative '../support'

module Molecule
  module Resources
    module Collaboration
      module ForumThread
        THREADS_TABLE = 'forum_threads'
        REPLIES_TABLE = 'forum_replies'
        VOTES_TABLE = 'forum_votes'
        THREAD_STATUSES = %w[open closed locked archived].freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "forum_threads" (
            "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "author_id" uuid NOT NULL,
            "category_id" uuid,
            "title" varchar(255) NOT NULL,
            "body" text NOT NULL,
            "slug" varchar(120) NOT NULL,
            "status" varchar(20) NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'closed', 'locked', 'archived')),
            "is_pinned" boolean NOT NULL DEFAULT false,
            "vote_score" integer NOT NULL DEFAULT 0,
            "reply_count" integer NOT NULL DEFAULT 0 CHECK ("reply_count" >= 0),
            "view_count" integer NOT NULL DEFAULT 0 CHECK ("view_count" >= 0),
            "last_activity_at" timestamptz NOT NULL DEFAULT current_timestamp,
            "created_at" timestamptz NOT NULL DEFAULT current_timestamp,
            "updated_at" timestamptz NOT NULL DEFAULT current_timestamp
          );
          CREATE INDEX IF NOT EXISTS "forum_threads_author_id_index" ON "forum_threads" ("author_id");
          CREATE INDEX IF NOT EXISTS "forum_threads_category_id_index" ON "forum_threads" ("category_id");
          CREATE INDEX IF NOT EXISTS "forum_threads_status_index" ON "forum_threads" ("status");
          CREATE INDEX IF NOT EXISTS "forum_threads_last_activity_index" ON "forum_threads" ("last_activity_at" DESC);
          CREATE INDEX IF NOT EXISTS "forum_threads_vote_score_index" ON "forum_threads" ("vote_score" DESC);
          CREATE TABLE IF NOT EXISTS "forum_replies" (
            "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "thread_id" uuid NOT NULL REFERENCES "forum_threads"("id") ON DELETE CASCADE,
            "parent_reply_id" uuid REFERENCES "forum_replies"("id") ON DELETE CASCADE,
            "author_id" uuid NOT NULL,
            "body" text NOT NULL,
            "vote_score" integer NOT NULL DEFAULT 0,
            "is_deleted" boolean NOT NULL DEFAULT false,
            "created_at" timestamptz NOT NULL DEFAULT current_timestamp,
            "updated_at" timestamptz NOT NULL DEFAULT current_timestamp
          );
          CREATE INDEX IF NOT EXISTS "forum_replies_thread_created_index" ON "forum_replies" ("thread_id", "created_at");
          CREATE INDEX IF NOT EXISTS "forum_replies_parent_reply_id_index" ON "forum_replies" ("parent_reply_id");
          CREATE TABLE IF NOT EXISTS "forum_votes" (
            "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "user_id" uuid NOT NULL,
            "target_type" varchar(20) NOT NULL CHECK ("target_type" IN ('thread', 'reply')),
            "target_id" uuid NOT NULL,
            "value" smallint NOT NULL CHECK ("value" IN (-1, 1)),
            "created_at" timestamptz NOT NULL DEFAULT current_timestamp,
            UNIQUE ("user_id", "target_type", "target_id")
          );
          CREATE INDEX IF NOT EXISTS "forum_votes_target_index" ON "forum_votes" ("target_type", "target_id");
        SQL

        # Service for forum thread CRUD and view counters.
        module Service
          module_function

          def list_threads(opts = {})
            o = Support.normalize_hash(opts)
            page = o['page'] || 1
            limit = o['limit'] || 25
            where = build_thread_where(o)
            data = Database.find_many(THREADS_TABLE, where:, orderBy: sort_order(o['sort']), limit:,
                                                     offset: (page - 1) * limit)
            { 'data' => data, 'total' => Database.count(THREADS_TABLE, where) }
          end

          def build_thread_where(opts)
            where = []
            where << { field: 'category_id', operator: '=', value: opts['category_id'] } if opts['category_id']
            where << { field: 'status', operator: '=', value: opts['status'] } if opts['status']
            where
          end

          def sort_order(sort)
            case sort
            when 'top' then [{ field: 'vote_score', direction: 'desc' }]
            when 'pinned' then [{ field: 'is_pinned', direction: 'desc' },
                                { field: 'last_activity_at', direction: 'desc' }]
            else [{ field: 'last_activity_at', direction: 'desc' }]
            end
          end

          def get_thread(thread_id) = Database.find_by_id(THREADS_TABLE, thread_id)

          def create_thread(author_id, data)
            d = Support.normalize_hash(data)
            attrs = {
              author_id:, category_id: d['category_id'], title: d['title'], body: d['body'],
              slug: Slug.slugify(d['title'], max_length: 120), status: 'open', is_pinned: false,
              vote_score: 0, reply_count: 0, view_count: 0, last_activity_at: Support.iso_now
            }
            Database.create(THREADS_TABLE, attrs)[:data]
          end

          def update_thread(thread_id, user_id, moderator, patch)
            thread = get_thread(thread_id)
            p = Support.normalize_hash(patch)
            return nil unless thread && (thread['author_id'] == user_id || moderator)
            return nil if (p.key?('is_pinned') || p.key?('status')) && !moderator

            Database.update_by_id(THREADS_TABLE, thread_id, p)
            get_thread(thread_id)
          end

          def delete_thread?(thread_id, user_id, moderator)
            thread = get_thread(thread_id)
            return false unless thread && (thread['author_id'] == user_id || moderator)

            Database.delete_by_id(THREADS_TABLE, thread_id)
            true
          end

          alias delete_thread delete_thread?

          def increment_view_count(thread_id)
            thread = get_thread(thread_id)
            return unless thread

            Database.update_by_id(THREADS_TABLE, thread_id, { view_count: (thread['view_count'] || 0) + 1 })
          end
        end

        # Service for forum replies and idempotent voting.
        module InteractionService
          module_function

          def list_replies(thread_id)
            Database.find_many(REPLIES_TABLE, where: [{ field: 'thread_id', operator: '=', value: thread_id }],
                                              orderBy: [{ field: 'created_at', direction: 'asc' }])
          end

          def create_reply(thread_id, author_id, data)
            d = Support.normalize_hash(data)
            thread = Service.get_thread(thread_id)
            return nil if !thread || %w[locked archived].include?(thread['status'])
            return nil unless valid_parent_reply?(thread_id, d['parent_reply_id'])

            reply = insert_reply(thread_id, author_id, d)
            Database.update_by_id(THREADS_TABLE, thread_id,
                                  { reply_count: (thread['reply_count'] || 0) + 1, last_activity_at: Support.iso_now })
            reply
          end

          def valid_parent_reply?(thread_id, parent_id)
            return true unless parent_id

            parent = Database.find_by_id(REPLIES_TABLE, parent_id)
            parent && parent['thread_id'] == thread_id
          end

          def insert_reply(thread_id, author_id, data)
            Database.create(REPLIES_TABLE, {
                              thread_id:, parent_reply_id: data['parent_reply_id'], author_id:,
                              body: data['body'], vote_score: 0, is_deleted: false
                            })[:data]
          end

          def delete_reply?(reply_id, user_id, moderator)
            reply = Database.find_by_id(REPLIES_TABLE, reply_id)
            return false unless reply && (reply['author_id'] == user_id || moderator)

            Database.update_by_id(REPLIES_TABLE, reply_id, { is_deleted: true, body: '[deleted]' })
            true
          end

          alias delete_reply delete_reply?

          def cast_vote(user_id, target_type, target_id, value)
            table = target_type == 'thread' ? THREADS_TABLE : REPLIES_TABLE
            target = Database.find_by_id(table, target_id)
            return nil unless target

            delta = apply_vote_delta(user_id, target_type, target_id, value)
            new_score = target['vote_score'] + delta
            Database.update_by_id(table, target_id, { vote_score: new_score }) unless delta.zero?
            { 'score' => new_score }
          end

          def apply_vote_delta(user_id, target_type, target_id, value)
            existing = Database.find_one(VOTES_TABLE, [
                                           { field: 'user_id', operator: '=', value: user_id },
                                           { field: 'target_type', operator: '=', value: target_type },
                                           { field: 'target_id', operator: '=', value: target_id }
                                         ])
            return insert_vote(user_id, target_type, target_id, value) unless existing
            return 0 if existing['value'] == value

            Database.update_by_id(VOTES_TABLE, existing['id'], { value: })
            value - existing['value']
          end

          def insert_vote(user_id, target_type, target_id, value)
            Database.create(VOTES_TABLE, { user_id:, target_type:, target_id:, value: })
            value
          end
        end
      end
    end
  end
end
