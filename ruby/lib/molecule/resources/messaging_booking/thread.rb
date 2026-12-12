# frozen_string_literal: true

require_relative 'router'
require_relative 'thread/handlers'

module Molecule
  module Resources
    module MessagingBooking
      # Threaded discussion resource matching @molecule/api-resource-thread.
      module Thread
        ROUTES = [
          { method: 'post', path: '/threads', handler: 'create', middlewares: ['authenticate'] },
          { method: 'get', path: '/threads', handler: 'list', middlewares: ['authenticate'] },
          { method: 'get', path: '/threads/unread', handler: 'unread', middlewares: ['authenticate'] },
          { method: 'get', path: '/threads/:threadId', handler: 'read', middlewares: ['authenticate'] },
          { method: 'patch', path: '/threads/:threadId', handler: 'update', middlewares: ['authenticate'] },
          { method: 'delete', path: '/threads/:threadId', handler: 'del', middlewares: ['authenticate'] },
          { method: 'get', path: '/threads/:threadId/messages', handler: 'listMessages',
            middlewares: ['authenticate'] },
          { method: 'post', path: '/threads/:threadId/messages', handler: 'createMessage',
            middlewares: ['authenticate'] },
          { method: 'put', path: '/threads/messages/:messageId', handler: 'updateMsg', middlewares: ['authenticate'] },
          { method: 'delete', path: '/threads/messages/:messageId', handler: 'deleteMsg',
            middlewares: ['authenticate'] },
          { method: 'post', path: '/threads/:threadId/read', handler: 'markThreadRead', middlewares: ['authenticate'] }
        ].freeze

        module_function

        def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

        def request_handler_map
          handlers = {
            'authenticate' => Handlers.method(:authenticate),
            'create' => Handlers.method(:create),
            'list' => Handlers.method(:list),
            'read' => Handlers.method(:read),
            'update' => Handlers.method(:update),
            'del' => Handlers.method(:del),
            'unread' => Handlers.method(:unread)
          }
          handlers.merge(message_handler_map)
        end

        def message_handler_map
          {
            'listMessages' => MessageHandlers.method(:list_messages),
            'createMessage' => MessageHandlers.method(:create_message),
            'updateMsg' => MessageHandlers.method(:update_msg),
            'deleteMsg' => MessageHandlers.method(:delete_msg),
            'markThreadRead' => MessageHandlers.method(:mark_thread_read)
          }
        end

        def mount_routes(router = Router.new) = router.mount_declarative(ROUTES, request_handler_map)
      end
    end
  end
end
