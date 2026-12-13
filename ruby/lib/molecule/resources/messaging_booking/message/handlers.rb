# frozen_string_literal: true

require_relative '../validator'
require_relative 'service'

module Molecule
  module Resources
    module MessagingBooking
      module Message
        # Shared message authorization and validation envelopes.
        module HandlerSupport
          module_function

          def failure(res, status, key, message) = Support.send_error(res, status, "message.error.#{key}", message)
          def failed(res, key, message, error) = Support.operation_failed(res, "message.error.#{key}", message, error)

          def validation(res, message)
            res.status(400).json({ 'error' => message, 'errorKey' => 'message.error.validationFailed' })
          end

          def with_param(req, res, name)
            user = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless user

            id = req.param("#{name.downcase}Id")
            return failure(res, 400, "missing#{name}Id", "#{name} ID is required") if id.to_s.empty?

            yield id, user
          end

          def with_thread(req, res)
            with_param(req, res, 'Thread') do |id, user|
              thread = Threads.require_participant(Threads.stored_id(id), user, 'Reader', id)
              yield id, thread
            end
          end

          def thread_error(res, error)
            case error.code
            when 'message.error.threadNotFound' then failure(res, 404, 'threadNotFound', 'Thread not found')
            when 'message.error.notParticipant'
              failure(res, 403, 'notParticipant', 'You are not a participant in this thread')
            else raise error
            end
          end

          def missing_message(res) = failure(res, 404, 'messageNotFound', 'Message not found or not editable')
          def limit(query) = Support.clamp_limit(query['limit'], default: 50)

          def with_valid_body(raw, res, schema)
            parsed = Validation.public_send(schema, raw)
            return yield parsed[:data] if parsed[:success]

            validation(res, Support.format_issues(parsed[:issues]))
          end
        end

        # Conversation listing, creation and read-state handlers.
        module ThreadHandlers
          module_function

          def create_thread(req, res)
            user = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless user

            HandlerSupport.with_valid_body(req.body, res, :parse_thread) do |body|
              respond_with_thread(res, user, Threads.stored_id(body['participantId']))
            end
          rescue StandardError => e
            HandlerSupport.failed(res, 'threadCreateFailed', 'Failed to create thread', e)
          end

          def respond_with_thread(res, user, participant)
            return HandlerSupport.validation(res, 'Participant ID is invalid') unless participant

            if participant == user
              return HandlerSupport.failure(res, 400, 'selfThread', 'Cannot start a thread with yourself')
            end

            res.status(201).json(Threads.get_or_create_thread(user, participant))
          end

          def list_threads(req, res)
            user = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless user

            limit = HandlerSupport.limit(req.query)
            offset = Support.parse_offset(req.query['offset']).clamp(0, 2_147_483_647)
            rows = Threads.list_threads_for_participant(user, limit:, offset:)
            res.json({ 'data' => rows, 'limit' => limit, 'offset' => offset })
          rescue StandardError => e
            HandlerSupport.failed(res, 'listThreadsFailed', 'Failed to list threads', e)
          end

          def read_thread(req, res)
            HandlerSupport.with_thread(req, res) { |_id, thread| res.json(thread) }
          rescue CodedError => e
            HandlerSupport.thread_error(res, e)
          rescue StandardError => e
            HandlerSupport.failed(res, 'readThreadFailed', 'Failed to read thread', e)
          end

          def mark_read(req, res)
            HandlerSupport.with_param(req, res, 'Thread') do |id, user|
              Threads.mark_read(id, user)
              res.status(204).finish
            end
          rescue CodedError => e
            HandlerSupport.thread_error(res, e)
          rescue StandardError => e
            HandlerSupport.failed(res, 'markReadFailed', 'Failed to mark thread as read', e)
          end

          def unread_count(_req, res)
            user = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless user

            res.json({ 'unreadCount' => Threads.get_total_unread_count(user) })
          rescue StandardError => e
            HandlerSupport.failed(res, 'unreadCountFailed', 'Failed to get unread count', e)
          end
        end

        # Message listing and sender-only mutation handlers.
        module Handlers
          module_function

          def list_messages(req, res)
            HandlerSupport.with_thread(req, res) { |id, _thread| respond_with_messages(res, id, req.query) }
          rescue CodedError => e
            HandlerSupport.thread_error(res, e)
          rescue StandardError => e
            HandlerSupport.failed(res, 'listMessagesFailed', 'Failed to list messages', e)
          end

          def respond_with_messages(res, id, query)
            before = query['before']
            if before.is_a?(String) && !before.empty?
              parsed = DateSupport.parse_js_time(before)
              return HandlerSupport.validation(res, 'Invalid message timestamp') unless parsed
            end
            limit = HandlerSupport.limit(query)
            rows = Service.list_messages(id, limit:, before: parsed && DateSupport.iso_ms(parsed))
            res.json({ 'data' => rows, 'limit' => limit })
          end

          def send_message(req, res)
            HandlerSupport.with_param(req, res, 'Thread') do |id, user|
              HandlerSupport.with_valid_body(req.body, res, :parse_send) do |body|
                result = Service.send_message(id, user, body['body'], body.fetch('attachments', []))
                res.status(201).json(result)
              end
            end
          rescue CodedError => e
            HandlerSupport.thread_error(res, e)
          rescue StandardError => e
            HandlerSupport.failed(res, 'sendFailed', 'Failed to send message', e)
          end

          def edit_message(req, res)
            HandlerSupport.with_param(req, res, 'Message') do |id, user|
              HandlerSupport.with_valid_body(req.body, res, :parse_body) do |body|
                message = Service.edit_message(id, user, body['body'])
                message ? res.json(message) : HandlerSupport.missing_message(res)
              end
            end
          rescue StandardError => e
            HandlerSupport.failed(res, 'editFailed', 'Failed to edit message', e)
          end

          def delete_message(req, res)
            HandlerSupport.with_param(req, res, 'Message') do |id, user|
              Service.delete_message(id, user) ? res.status(204).finish : HandlerSupport.missing_message(res)
            end
          rescue StandardError => e
            HandlerSupport.failed(res, 'deleteFailed', 'Failed to delete message', e)
          end
        end

        # Message, thread and attachment schemas.
        module Validation
          module_function

          def parse_thread(raw)
            parser = SchemaParser.new(raw)
            parser.str('participantId', required: true, min: 1, max: 255) if parser.valid_object?
            parser.result
          end

          def parse_send(raw) = parse_body(raw, attachments: true)

          def parse_body(raw, attachments: false)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('body', required: true, min: 1, max: 10_000, non_blank: true)
            parser.array('attachments', max: 20, &method(:parse_attachment)) if attachments
            parser.result
          end

          def parse_attachment(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('url', required: true, url: true, max: 2048)
            parser.str('mime', required: true, min: 1, max: 255)
            parser.result
          end
        end
      end
    end
  end
end
