# frozen_string_literal: true

require_relative '../support'

module Molecule
  module Resources
    module MessagingBooking
      module Thread
        THREADS_TABLE = 'threads'
        MESSAGES_TABLE = 'thread_messages'
        READ_STATUS_TABLE = 'thread_read_status'

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "threads" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "title" VARCHAR(500) NOT NULL,
            "creatorId" UUID NOT NULL,
            "resourceType" VARCHAR(255),
            "resourceId" VARCHAR(255),
            "closed" BOOLEAN NOT NULL DEFAULT false,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "idx_threads_creator" ON "threads" ("creatorId");
          CREATE INDEX IF NOT EXISTS "idx_threads_resource" ON "threads" ("resourceType", "resourceId");
          CREATE TABLE IF NOT EXISTS "thread_messages" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "threadId" UUID NOT NULL REFERENCES "threads"("id") ON DELETE CASCADE,
            "userId" UUID NOT NULL,
            "body" TEXT NOT NULL,
            "editedAt" TIMESTAMPTZ,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE ("threadId", "id")
          );
          CREATE INDEX IF NOT EXISTS "idx_thread_messages_user" ON "thread_messages" ("userId");
          CREATE TABLE IF NOT EXISTS "thread_read_status" (
            "threadId" UUID NOT NULL,
            "userId" UUID NOT NULL,
            "lastReadMessageId" UUID NOT NULL,
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY ("threadId", "userId"),
            FOREIGN KEY ("threadId", "lastReadMessageId") REFERENCES "thread_messages" ("threadId", "id") ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS "idx_thread_read_status_message" ON "thread_read_status" ("threadId", "lastReadMessageId");
          CREATE INDEX IF NOT EXISTS "idx_thread_read_status_user" ON "thread_read_status" ("userId");
        SQL

        UNREAD_SQL = <<~SQL
          SELECT COUNT(*) AS count FROM "threads" thread
          LEFT JOIN "thread_read_status" status ON status."threadId" = thread."id" AND status."userId" = $1
          LEFT JOIN "thread_messages" last_read ON last_read."threadId" = thread."id" AND last_read."id" = status."lastReadMessageId"
          WHERE thread."creatorId" = $1 AND EXISTS (
            SELECT 1 FROM "thread_messages" message WHERE message."threadId" = thread."id"
            AND (last_read."id" IS NULL OR message."createdAt" > last_read."createdAt")
          )
        SQL

        # Thread persistence service matching @molecule/api-resource-thread.
        module Service
          module_function

          def with_thread_write(&block)
            pool = Database.pool
            return yield unless pool.respond_to?(:transaction)

            Database.with_transaction do
              Database.query('UPDATE "threads" SET "updatedAt" = "updatedAt" WHERE 1 = 0')
              block.call
            end
          end

          def create_thread(creator_id, data)
            Database.create(THREADS_TABLE, {
                              'title' => data['title'], 'creatorId' => creator_id,
                              'resourceType' => data['resourceType'], 'resourceId' => data['resourceId'],
                              'closed' => false
                            })[:data]
          end

          def get_thread_by_id(thread_id) = Database.find_by_id(THREADS_TABLE, thread_id)

          def get_threads(user_id, options = {})
            limit = options[:limit] || 20
            offset = options[:offset] || 0
            where = thread_where(user_id, options)
            order = [{ field: 'updatedAt', direction: 'desc' }, { field: 'id', direction: 'asc' }]
            data = Database.find_many(THREADS_TABLE, where:, orderBy: order, limit:, offset:)
            { 'data' => data, 'total' => Database.count(THREADS_TABLE, where), 'limit' => limit, 'offset' => offset }
          end

          def thread_where(user_id, options)
            where = [{ field: 'creatorId', operator: '=', value: user_id }]
            %i[resourceType resourceId closed].each do |key|
              where << { field: key.to_s, operator: '=', value: options[key] } unless options[key].nil?
            end
            where
          end

          def update_thread(thread_id, user_id, data)
            existing = Database.find_by_id(THREADS_TABLE, thread_id)
            return nil unless existing && existing['creatorId'] == user_id

            updates = { 'updatedAt' => DateSupport.iso_now }
            updates['title'] = data['title'] if data.key?('title')
            updates['closed'] = data['closed'] if data.key?('closed')
            Database.update_by_id(THREADS_TABLE, thread_id, updates)[:data]
          end

          def delete_thread?(thread_id, user_id)
            existing = Database.find_by_id(THREADS_TABLE, thread_id)
            return false unless existing && existing['creatorId'] == user_id

            Database.delete_by_id(THREADS_TABLE, thread_id)
            true
          end
          alias delete_thread delete_thread?
        end

        # Thread message and read-tracking service methods.
        module MessageService
          module_function

          def add_message(thread_id, user_id, data)
            Service.with_thread_write do
              thread = Database.find_by_id(THREADS_TABLE, thread_id)
              next nil unless thread && !thread['closed'] && thread['creatorId'] == user_id

              msg = Database.create(MESSAGES_TABLE, { 'threadId' => thread_id, 'userId' => user_id,
                                                      'body' => data['body'], 'editedAt' => nil })[:data]
              Database.update_by_id(THREADS_TABLE, thread_id, { 'updatedAt' => DateSupport.iso_now })
              msg
            end
          end

          def get_messages(thread_id, options = {})
            limit = options[:limit] || 50
            offset = options[:offset] || 0
            where = [{ field: 'threadId', operator: '=', value: thread_id }]
            order = [{ field: 'createdAt', direction: 'asc' }, { field: 'id', direction: 'asc' }]
            data = Database.find_many(MESSAGES_TABLE, where:, orderBy: order, limit:, offset:)
            { 'data' => data, 'total' => Database.count(MESSAGES_TABLE, where), 'limit' => limit, 'offset' => offset }
          end

          def update_message(message_id, user_id, data)
            existing = Database.find_by_id(MESSAGES_TABLE, message_id)
            return nil unless existing && existing['userId'] == user_id

            now = DateSupport.iso_now
            Database.update_by_id(MESSAGES_TABLE, message_id,
                                  { 'body' => data['body'], 'editedAt' => now, 'updatedAt' => now })[:data]
          end

          def delete_message?(message_id, user_id)
            existing = Database.find_by_id(MESSAGES_TABLE, message_id)
            return false unless existing && existing['userId'] == user_id

            Database.delete_by_id(MESSAGES_TABLE, message_id)
            true
          end
          alias delete_message delete_message?

          def mark_read?(thread_id, user_id, last_read_message_id)
            Service.with_thread_write do
              next false unless owned_thread_and_message?(thread_id, user_id, last_read_message_id)

              upsert_read_status(thread_id, user_id, last_read_message_id)
              true
            end
          end
          alias mark_read mark_read?

          def owned_thread_and_message?(thread_id, user_id, message_id)
            thread = Database.find_one(THREADS_TABLE, [{ field: 'id', operator: '=', value: thread_id },
                                                       { field: 'creatorId', operator: '=', value: user_id }])
            return false unless thread

            !Database.find_one(MESSAGES_TABLE, [{ field: 'id', operator: '=', value: message_id },
                                                { field: 'threadId', operator: '=', value: thread_id }]).nil?
          end

          def upsert_read_status(thread_id, user_id, message_id)
            where = [{ field: 'threadId', operator: '=', value: thread_id },
                     { field: 'userId', operator: '=', value: user_id }]
            update = { 'lastReadMessageId' => message_id, 'updatedAt' => DateSupport.iso_now }
            res = Database.update_many(READ_STATUS_TABLE, where, update)
            return unless res[:affected].to_i.zero?

            Database.create(READ_STATUS_TABLE, update.merge('threadId' => thread_id, 'userId' => user_id))
          end

          def get_unread_count(user_id)
            rows = Database.query(UNREAD_SQL, [user_id])[:rows]
            rows.first&.[]('count').to_i
          end
        end
      end
    end
  end
end
