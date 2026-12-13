# frozen_string_literal: true

require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module MessagingBooking
      module Message
        THREADS_TABLE = 'message_threads'
        MESSAGES_TABLE = 'messages'
        MESSAGE_REALTIME_EVENTS = { messageSent: 'message:sent', messageRead: 'message:read' }.freeze

        # Direct conversation lookup, pagination and unread state.
        module Threads
          module_function

          def stored_id(id)
            return id unless Database.pool?
            return unless id.is_a?(String)

            digits = id.sub(/\A(?:urn:uuid:|uuid:)/, '').gsub(/\A\{+|\}+\z/, '').delete('-')
            return unless digits.match?(/\A[0-9a-f]{32}\z/i)

            digits.downcase.sub(/\A(.{8})(.{4})(.{4})(.{4})(.{12})\z/, '\1-\2-\3-\4-\5')
          end

          def canonicalise_participants(first, second)
            raise ArgumentError, 'Cannot create a 1:1 thread with the same participant on both sides' if first == second

            [first, second].sort
          end

          def get_or_create_thread(first, second)
            a, b = canonicalise_participants(first, second)
            pair = { 'participantAId' => a, 'participantBId' => b }
            find_or_create(pair)
          rescue StandardError => e
            raise unless pair && Support.unique_violation?(e)

            # A concurrent creator inserted the canonical pair first.
            Database.find_one(THREADS_TABLE, Support.where(pair)) || raise
          end

          def find_or_create(pair)
            Database.find_one(THREADS_TABLE, Support.where(pair)) ||
              Database.create(THREADS_TABLE, pair.merge('lastMessageAt' => nil, 'unreadCountA' => 0,
                                                        'unreadCountB' => 0))[:data] ||
              raise('Failed to create message thread')
          end

          def get_thread_by_id(thread_id)
            id = stored_id(thread_id)
            Database.find_by_id(THREADS_TABLE, id) if id
          end

          def participant?(thread, user) = thread.values_at('participantAId', 'participantBId').include?(user)

          def list_threads_for_participant(user, limit: 50, offset: 0)
            limit = page_size(limit)
            return list_sql_threads(user, limit, offset) if sql_threads?

            order = Support.order(lastMessageAt: :desc, id: :desc)
            matches = participant_rows(user, limit: limit + offset, orderBy: order)
            matches.sort_by { |row| [row['lastMessageAt'].to_s, row['id']] }.reverse.slice(offset, limit) || []
          end

          def sql_threads?
            return false unless Database.pool?

            pool = Database.pool
            pool.respond_to?(:dialect) && %i[postgresql sqlite].include?(pool.dialect)
          end

          def list_sql_threads(user, limit, offset)
            sql = <<~SQL
              SELECT * FROM "message_threads" WHERE "participantAId" = $1 OR "participantBId" = $1
              ORDER BY "lastMessageAt" DESC NULLS LAST, "id" DESC LIMIT $2 OFFSET $3
            SQL
            Database.query(sql, [user, limit, offset])[:rows]
          end

          def participant_rows(user, options = {})
            %w[participantAId participantBId].flat_map do |field|
              Database.find_many(THREADS_TABLE, options.merge(where: Support.where(field => user)))
            end
          end

          def page_size(value) = value&.positive? ? [value, 200].min : 50

          def get_total_unread_count(user)
            return sql_unread_count(user) if sql_threads?

            participant_rows(user).sum { |thread| thread[unread_field(thread, user)].to_i }
          end

          def sql_unread_count(user)
            sql = <<~SQL
              SELECT COALESCE(SUM(CASE WHEN "participantAId" = $1 THEN "unreadCountA" ELSE "unreadCountB" END), 0) AS total
              FROM "message_threads" WHERE "participantAId" = $1 OR "participantBId" = $1
            SQL
            Database.query(sql, [user])[:rows].first.fetch('total').to_i
          end

          def unread_field(thread, user) = thread['participantAId'] == user ? 'unreadCountA' : 'unreadCountB'

          def mark_read(thread_id, user)
            id = stored_id(thread_id)
            now = Support.with_row_write(THREADS_TABLE, id) do
              thread = require_participant(id, user, 'Reader', thread_id)
              time = DateSupport.iso_now
              Database.update_by_id(THREADS_TABLE, id, { unread_field(thread, user) => 0, 'updatedAt' => time })
              time
            end
            payload = { 'threadId' => id, 'readerId' => user, 'readAt' => now }
            Support.broadcast_realtime(thread_room_id(id), MESSAGE_REALTIME_EVENTS[:messageRead], payload)
            nil
          end

          def require_participant(id, user, actor, requested_id)
            thread = id && Database.find_by_id(THREADS_TABLE, id)
            unless thread
              raise CodedError.new('message.error.threadNotFound', "Thread not found: #{requested_id}",
                                   status_code: 404)
            end
            unless participant?(thread, user)
              raise CodedError.new('message.error.notParticipant', "#{actor} is not a participant in this thread",
                                   status_code: 403)
            end

            thread
          end

          def thread_room_id(id) = "thread:#{id}"
        end

        # Direct message persistence and sender-only edits and deletion.
        module Service
          module_function

          def send_message(thread_id, user, body, attachments = [])
            require_body(body)
            id = Threads.stored_id(thread_id)
            message = Support.with_row_write(THREADS_TABLE, id) do
              thread = Threads.require_participant(id, user, 'Sender', thread_id)
              persist_message(id, user, body, attachments, thread)
            end
            Support.broadcast_realtime(Threads.thread_room_id(id), MESSAGE_REALTIME_EVENTS[:messageSent], message)
            message
          end

          def persist_message(id, user, body, attachments, thread)
            now = DateSupport.iso_now
            attrs = { 'threadId' => id, 'senderId' => user, 'body' => body, 'attachments' => attachments,
                      'createdAt' => now, 'editedAt' => nil, 'deletedAt' => nil }
            message = Database.create(MESSAGES_TABLE, attrs)[:data] || raise('Failed to persist message')
            field = Threads.unread_field(thread, user) == 'unreadCountA' ? 'unreadCountB' : 'unreadCountA'
            Database.update_by_id(THREADS_TABLE, id, { 'lastMessageAt' => now, field => thread[field].to_i + 1,
                                                       'updatedAt' => now })
            normalize(message)
          end

          def list_messages(thread_id, limit: 50, before: nil)
            id = Threads.stored_id(thread_id)
            return [] unless id

            where = Support.where(threadId: id)
            where << { field: 'createdAt', operator: '<', value: before } if before
            order = Support.order(createdAt: :desc, id: :desc)
            Database.find_many(MESSAGES_TABLE, where:, orderBy: order, limit: Threads.page_size(limit)).map do |row|
              normalize(row)
            end
          end

          def count_messages(thread_id)
            id = Threads.stored_id(thread_id)
            id ? Database.count(MESSAGES_TABLE, Support.where(threadId: id)) : 0
          end

          def edit_message(message_id, user, body)
            require_body(body)
            with_editable_message(message_id, user) do |id|
              row = Database.update_by_id(MESSAGES_TABLE, id,
                                          { 'body' => body, 'editedAt' => DateSupport.iso_now })[:data]
              normalize(row) if row
            end
          end

          def delete_message(message_id, user)
            with_editable_message(message_id, user) do |id|
              Database.update_by_id(MESSAGES_TABLE, id, { 'deletedAt' => DateSupport.iso_now, 'body' => '',
                                                          'attachments' => [] })
              true
            end || false
          end

          def with_editable_message(message_id, user)
            id = Threads.stored_id(message_id)
            return unless id

            Support.with_row_write(MESSAGES_TABLE, id) do
              row = Support.owned_row(MESSAGES_TABLE, id, user, 'senderId')
              yield id if row && !row['deletedAt']
            end
          end

          def require_body(body)
            raise ArgumentError, 'Message body must be non-empty' if body.to_s.strip.empty?
          end

          def normalize(row)
            return row unless row.key?('attachments')

            attachments = row['attachments']
            attachments = JSON.parse(attachments) if attachments.is_a?(String)
            row.merge('attachments' => attachments.is_a?(Array) ? attachments : [])
          rescue JSON::ParserError => _e
            # Legacy malformed attachments are omitted from the message payload.
            row.merge('attachments' => [])
          end
        end
      end
    end
  end
end
