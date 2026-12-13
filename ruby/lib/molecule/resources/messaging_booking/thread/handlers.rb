# frozen_string_literal: true

require_relative '../validator'
require_relative 'service'

module Molecule
  module Resources
    module MessagingBooking
      module Thread
        # Zod-compatible validation schemas for threads and thread messages.
        module Validation
          module_function

          def parse_create(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('title', required: true, min: 1, max: 500)
            parser.str('resourceType', min: 1, max: 255)
            parser.str('resourceId', min: 1, max: 255)
            parser.result
          end

          def parse_update(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('title', min: 1, max: 500)
            parser.bool('closed')
            parser.result
          end

          def parse_message(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('body', required: true, min: 1, max: 10_000)
            parser.result
          end
        end

        # Shared helpers for thread HTTP handlers.
        module HandlerSupport
          module_function

          def require_uid_and_param(req, res, param_name, err_key, fallback)
            uid = Support.session_user_id(res)
            return [Support.send_unauthorized(res) && nil, nil] unless uid

            val = req.param(param_name)
            return [uid, val] unless val.to_s.empty?

            Support.send_error(res, 400, err_key, fallback)
            [nil, nil]
          end

          def send_not_found(res) = Support.send_error(res, 404, 'resource.error.notFound', 'Not found.')

          def send_validation(res, issues)
            res.status(400).json({ 'error' => Support.format_issues(issues),
                                   'errorKey' => 'thread.error.validationFailed' })
          end

          def parse_closed(raw)
            return true if raw == 'true'
            return false if raw == 'false'

            nil
          end
        end

        # HTTP handlers for thread CRUD and unread counts.
        module Handlers
          module_function

          def authenticate(_req, res, next_fn)
            return next_fn.call if Support.session_user_id(res)

            Support.send_unauthorized(res)
          end

          def create(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            parsed = Validation.parse_create(req.body)
            return HandlerSupport.send_validation(res, parsed[:issues]) unless parsed[:success]

            res.status(201).json(Service.create_thread(uid, parsed[:data]))
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.createFailed', 'Failed to create thread')
          end

          def list(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            opts = list_options(req.query)
            res.json(Service.get_threads(uid, opts))
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.listFailed', 'Failed to list threads')
          end

          def list_options(query)
            { limit: Support.clamp_limit(query['limit'], default: 20, max: 500),
              offset: Support.parse_offset(query['offset']),
              resourceType: query['resourceType'],
              resourceId: query['resourceId'],
              closed: HandlerSupport.parse_closed(query['closed']) }
          end

          def read(req, res)
            uid, tid = HandlerSupport.require_uid_and_param(req, res, 'threadId', 'thread.error.missingId',
                                                            'Thread ID is required')
            return unless uid

            thread = Service.get_thread_by_id(tid)
            return HandlerSupport.send_not_found(res) unless thread && thread['creatorId'] == uid

            res.json(thread)
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.readFailed', 'Failed to read thread')
          end

          def update(req, res)
            uid, tid = HandlerSupport.require_uid_and_param(req, res, 'threadId', 'thread.error.missingId',
                                                            'Thread ID is required')
            return unless uid

            parsed = Validation.parse_update(req.body)
            return HandlerSupport.send_validation(res, parsed[:issues]) unless parsed[:success]

            thread = Service.update_thread(tid, uid, parsed[:data])
            thread ? res.json(thread) : HandlerSupport.send_not_found(res)
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.updateFailed', 'Failed to update thread')
          end

          def del(req, res)
            uid, tid = HandlerSupport.require_uid_and_param(req, res, 'threadId', 'thread.error.missingId',
                                                            'Thread ID is required')
            return unless uid

            Service.delete_thread?(tid, uid) ? res.status(204).finish : HandlerSupport.send_not_found(res)
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.deleteFailed', 'Failed to delete thread')
          end

          def unread(_req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            res.json({ 'count' => MessageService.get_unread_count(uid) })
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.unreadFailed', 'Failed to get unread count')
          end
        end

        # HTTP handlers for thread messages and read markers.
        module MessageHandlers
          module_function

          def list_messages(req, res)
            uid, tid = HandlerSupport.require_uid_and_param(req, res, 'threadId', 'thread.error.missingId',
                                                            'Thread ID is required')
            return unless uid

            thread = Service.get_thread_by_id(tid)
            return HandlerSupport.send_not_found(res) unless thread && thread['creatorId'] == uid

            opts = { limit: Support.clamp_limit(req.query['limit'], default: 50, max: 500),
                     offset: Support.parse_offset(req.query['offset']) }
            res.json(MessageService.get_messages(tid, opts))
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.messagesFailed', 'Failed to list messages')
          end

          def create_message(req, res)
            uid, tid = HandlerSupport.require_uid_and_param(req, res, 'threadId', 'thread.error.missingId',
                                                            'Thread ID is required')
            return unless uid

            parsed = Validation.parse_message(req.body)
            return HandlerSupport.send_validation(res, parsed[:issues]) unless parsed[:success]

            msg = MessageService.add_message(tid, uid, parsed[:data])
            return res.status(201).json(msg) if msg

            Support.send_error(res, 404, 'thread.error.closedOrNotFound', 'Thread is closed or not found')
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.messageFailed', 'Failed to create message')
          end

          def update_msg(req, res)
            uid, mid = HandlerSupport.require_uid_and_param(req, res, 'messageId', 'thread.error.missingMessageId',
                                                            'Message ID is required')
            return unless uid

            parsed = Validation.parse_message(req.body)
            return HandlerSupport.send_validation(res, parsed[:issues]) unless parsed[:success]

            msg = MessageService.update_message(mid, uid, parsed[:data])
            msg ? res.json(msg) : HandlerSupport.send_not_found(res)
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.updateMessageFailed', 'Failed to update message')
          end

          def delete_msg(req, res)
            uid, mid = HandlerSupport.require_uid_and_param(req, res, 'messageId', 'thread.error.missingMessageId',
                                                            'Message ID is required')
            return unless uid

            MessageService.delete_message?(mid, uid) ? res.status(204).finish : HandlerSupport.send_not_found(res)
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.deleteMessageFailed', 'Failed to delete message')
          end

          def mark_thread_read(req, res)
            uid, tid = HandlerSupport.require_uid_and_param(req, res, 'threadId', 'thread.error.missingId',
                                                            'Thread ID is required')
            return unless uid

            mid = Support.normalize_hash(req.body)['lastReadMessageId']
            unless mid.is_a?(String) && !mid.empty?
              return Support.send_error(res, 400, 'thread.error.missingMessageId', 'Message ID is required')
            end

            MessageService.mark_read?(tid, uid, mid) ? res.status(204).finish : HandlerSupport.send_not_found(res)
          rescue StandardError
            Support.send_error(res, 500, 'thread.error.markReadFailed', 'Failed to mark thread as read')
          end
        end
      end
    end
  end
end
