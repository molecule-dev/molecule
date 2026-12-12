# frozen_string_literal: true

require_relative 'router'
require_relative 'message/handlers'

module Molecule
  module Resources
    module MessagingBooking
      # Direct messaging resource matching @molecule/api-resource-message.
      module Message
        ROUTES = [
          ['post', '/message-threads', 'createThread'],
          ['get', '/message-threads', 'listThreads'],
          ['get', '/message-threads/unread-count', 'unreadCount'],
          ['get', '/message-threads/:threadId', 'readThread'],
          ['get', '/message-threads/:threadId/messages', 'listMessages'],
          ['post', '/message-threads/:threadId/messages', 'sendMessage'],
          ['post', '/message-threads/:threadId/read', 'markRead'],
          ['patch', '/message-threads/messages/:messageId', 'editMessage'],
          ['delete', '/message-threads/messages/:messageId', 'deleteMessage']
        ].map do |method, path, handler|
          { method:, path:, handler:, middlewares: ['authenticate'] }
        end.freeze

        module_function

        def prepare(db = nil)
          Support.register_locales('@molecule/api-locales-resource-message')
          Support.apply_schema(SCHEMA_SQL, db)
        end

        def mount_routes(router = Router.new) = router.mount_declarative(ROUTES, request_handler_map)

        def request_handler_map
          { 'authenticate' => Support.method(:authenticate), 'createThread' => ThreadHandlers.method(:create_thread),
            'listThreads' => ThreadHandlers.method(:list_threads), 'readThread' => ThreadHandlers.method(:read_thread),
            'markRead' => ThreadHandlers.method(:mark_read), 'unreadCount' => ThreadHandlers.method(:unread_count),
            'listMessages' => Handlers.method(:list_messages), 'sendMessage' => Handlers.method(:send_message),
            'editMessage' => Handlers.method(:edit_message), 'deleteMessage' => Handlers.method(:delete_message) }
        end
      end
    end
  end
end
