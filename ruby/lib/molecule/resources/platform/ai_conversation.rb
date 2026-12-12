# frozen_string_literal: true

require 'json'
require_relative 'support'

module Molecule
  module Resources
    module Platform
      # Storage and ownership helpers for @molecule/api-resource-ai-conversation.
      module AiConversationStorage
        TABLE = 'conversations'
        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "conversations" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "projectId" UUID NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
            "messages" JSONB NOT NULL DEFAULT '[]',
            "aiContext" JSONB NOT NULL DEFAULT '{}',
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "conversations_projectId_index" ON "conversations" ("projectId");
        SQL

        module_function

        def decode_conversation(row)
          base = HttpHelpers.stringify_row(row)
          msgs = decode_json(base['messages'])
          ctx = decode_json(base['aiContext'])
          base.merge('messages' => msgs.is_a?(Array) ? msgs : [], 'aiContext' => ctx.is_a?(Hash) ? ctx : {})
        end

        def decode_json(value)
          return value unless value.is_a?(String)

          JSON.parse(value)
        rescue JSON::ParserError
          nil
        end

        def find_conversation(project_id)
          where = [{ field: 'projectId', operator: '=', value: project_id }]
          row = oldest_row(where)
          row ? decode_conversation(row) : nil
        end

        def oldest_row(where)
          return Store.find_one(TABLE, where) unless Store.pool?

          order = [{ field: 'createdAt', direction: 'asc' }, { field: 'id', direction: 'asc' }]
          Store.find_many(TABLE, where:, orderBy: order, limit: 1).first
        end

        def find_conversation_by_id(project_id, id)
          row = Store.find_one(TABLE, [{ field: 'id', operator: '=', value: id },
                                       { field: 'projectId', operator: '=', value: project_id }])
          row ? decode_conversation(row) : nil
        end

        def with_project_conversation(project_id, &work)
          return work.call unless Store.pool? && Store.pool.respond_to?(:transaction)

          Store.with_transaction do
            Store.query('UPDATE "projects" SET "updatedAt" = "updatedAt" WHERE "id" = $1', [project_id])
            work.call
          end
        end

        def track_event(name, properties)
          provider = Bond.get('analytics')
          provider&.track(name:, properties:)
        rescue StandardError
          nil
        end

        def ai_provider
          return Molecule::Ai.provider if defined?(Molecule::Ai)

          selected = Bond.get('ai')
          return selected if selected

          named = Bond.get_all('ai')
          named.values.first if named.size == 1
        end
      end

      # SSE framing, chat parameter building, and attachment conversion for AI conversations.
      module AiConversationStream
        module_function

        def start_sse(res, conversation_id)
          res.set_header('Content-Type', 'text/event-stream')
          res.set_header('Cache-Control', 'no-cache')
          res.set_header('X-Accel-Buffering', 'no')
          res.set_header('Connection', 'keep-alive')
          res.flush_headers
          write_sse(res, type: 'conversation', id: conversation_id)
        end

        def emit_no_provider(res)
          msg = Molecule::I18n.t('conversation.error.aiNotConfigured', default: 'AI provider not configured')
          write_sse(res, type: 'error', message: msg, errorKey: 'conversation.error.aiNotConfigured')
          finish_sse(res)
        end

        def write_sse(res, payload) = res.write("data: #{JSON.generate(payload)}\n\n")

        def finish_sse(res)
          write_sse(res, type: 'done')
          res.end_response
        end

        def build_chat_params(conversation, input)
          msgs = conversation['messages'].map { |m| { role: m['role'], content: m['content'] } }
          attachments = input['attachments']
          attach_blocks(msgs.last, attachments) if attachments.is_a?(Array) && !attachments.empty?
          optional_chat_params(conversation, input).merge(messages: msgs, stream: true)
        end

        def optional_chat_params(conversation, input)
          params = {}
          sys = conversation.dig('aiContext', 'system')
          params[:system] = sys if sys.is_a?(String)
          params[:model] = input['model'] if input['model']
          params
        end

        def attach_blocks(last_msg, attachments)
          blocks = []
          blocks << { type: 'text', text: last_msg[:content] } if last_msg[:content] && !last_msg[:content].empty?
          attachments.each { |att| blocks << attachment_to_block(att) }
          last_msg[:content] = blocks
        end

        def attachment_to_block(att)
          media = att['mediaType']
          return { type: 'image', mediaType: media, data: att['data'] } if media.start_with?('image/')
          return pdf_block(att, media) if media == 'application/pdf'
          return { type: 'audio', mediaType: media, data: att['data'] } if media.start_with?('audio/')
          return { type: 'video', mediaType: media, data: att['data'] } if media.start_with?('video/')

          { type: 'text', text: "[Unsupported attachment: #{att['filename'] || media}]" }
        end

        def pdf_block(att, media)
          { type: 'document', mediaType: media, data: att['data'], filename: att['filename'] }
        end

        def handle_event(res, event, state)
          case event['type']
          when 'text' then handle_text(res, event, state)
          when 'tool_use' then handle_tool_use(res, event, state)
          when 'usage', 'done' then handle_usage_or_done(res, event, state)
          when 'error' then write_sse(res, event)
          end
        end

        def handle_text(res, event, state)
          state[:text] << event['content'].to_s
          write_sse(res, event)
        end

        def handle_tool_use(res, event, state)
          state[:tools] << { 'id' => event['id'], 'name' => event['name'], 'input' => event['input'] }
          write_sse(res, event)
        end

        def handle_usage_or_done(res, event, state)
          usage = event['usage']
          if usage.is_a?(Hash)
            u = usage.transform_keys(&:to_s)
            state[:in_tok] = u['inputTokens'].to_i
            state[:out_tok] = u['outputTokens'].to_i
          end
          write_sse(res, event) if event['type'] == 'done'
        end

        def bad_message(res)
          HttpHelpers.error_json(res, 400, 'conversation.error.messageRequired', 'message is required')
        end
      end

      # Streaming SSE chat handler for @molecule/api-resource-ai-conversation.
      module AiConversationChat
        module_function

        def call(req, res)
          return unless AiConversation.ensure_project_access?(req, res)

          input = req.body.is_a?(Hash) ? req.body : {}
          return AiConversationStream.bad_message(res) unless valid_chat_input?(input)

          conversation = persist_user_message(req.params['projectId'], input['message'])
          AiConversationStorage.track_event('conversation.message_sent',
                                            projectId: req.params['projectId'], conversationId: conversation['id'])
          stream_response(req, res, conversation, input)
        end

        def valid_chat_input?(input)
          msg = input['message']
          msg.is_a?(String) && !msg.empty? &&
            (input['model'].nil? || input['model'].is_a?(String)) &&
            valid_attachments?(input['attachments'])
        end

        def valid_attachments?(attachments)
          attachments.nil? || (attachments.is_a?(Array) && attachments.all? { |att| valid_attachment?(att) })
        end

        def valid_attachment?(att)
          att.is_a?(Hash) && att['mediaType'].is_a?(String) && att['data'].is_a?(String) &&
            (att['filename'].nil? || att['filename'].is_a?(String))
        end

        def persist_user_message(project_id, message)
          user_msg = { 'role' => 'user', 'content' => message, 'timestamp' => HttpHelpers.iso_now }
          AiConversationStorage.with_project_conversation(project_id) { append_or_create(project_id, user_msg) }
        end

        def append_or_create(project_id, user_msg)
          current = AiConversationStorage.find_conversation(project_id)
          return create_conversation(project_id, user_msg) unless current

          messages = current['messages'] + [user_msg]
          Store.update_by_id(AiConversationStorage::TABLE, current['id'],
                             messages: JSON.generate(messages), updatedAt: HttpHelpers.iso_now)
          current.merge('messages' => messages)
        end

        def create_conversation(project_id, user_msg)
          created = Store.create(AiConversationStorage::TABLE,
                                 projectId: project_id, messages: JSON.generate([user_msg]), aiContext: '{}')
          AiConversationStorage.decode_conversation(created[:data])
        end

        def stream_response(req, res, conversation, input)
          AiConversationStream.start_sse(res, conversation['id'])
          provider = AiConversationStorage.ai_provider
          return AiConversationStream.emit_no_provider(res) unless provider

          run_stream(req, res, conversation, input, provider)
        end

        def run_stream(req, res, conversation, input, provider)
          state = { aborted: false, text: +'', tools: [], in_tok: 0, out_tok: 0 }
          listener = -> { state[:aborted] = true }
          res.on(:close, &listener)
          req.on(:close, &listener)
          consume_provider(res, conversation, input, provider, state)
          finalize_stream(res, conversation, input, state)
        end

        def consume_provider(res, conversation, input, provider, state)
          provider.chat(AiConversationStream.build_chat_params(conversation, input)).each do |event|
            break if state[:aborted]

            AiConversationStream.handle_event(res, event.transform_keys(&:to_s), state)
          end
        rescue StandardError
          emit_stream_error(res, conversation['id'], state)
        end

        def emit_stream_error(res, conversation_id, state)
          AiConversationStorage.track_event('conversation.ai_error', conversationId: conversation_id)
          return if state[:aborted]

          msg = Molecule::I18n.t('conversation.error.streamError', default: 'AI streaming error')
          AiConversationStream.write_sse(res, type: 'error', message: msg, errorKey: 'conversation.error.streamError')
        end

        def finalize_stream(res, conversation, input, state)
          track_usage(conversation, input, state)
          persist_assistant(conversation, state)
          AiConversationStream.finish_sse(res) unless state[:aborted]
        end

        def track_usage(conversation, input, state)
          return if state[:aborted] || (state[:in_tok].zero? && state[:out_tok].zero?)

          AiConversationStorage.track_event('conversation.ai_response',
                                            projectId: conversation['projectId'], conversationId: conversation['id'],
                                            model: input['model'], inputTokens: state[:in_tok],
                                            outputTokens: state[:out_tok], toolCallCount: state[:tools].length)
        end

        def persist_assistant(conversation, state)
          return if state[:text].empty? && state[:tools].empty?

          msg = { 'role' => 'assistant', 'content' => state[:text], 'timestamp' => HttpHelpers.iso_now }
          msg['toolCalls'] = state[:tools] unless state[:tools].empty?
          save_assistant_message(conversation, msg)
        end

        def save_assistant_message(conversation, msg)
          project_id = conversation['projectId']
          AiConversationStorage.with_project_conversation(project_id) do
            cur = current_conversation(project_id, conversation)
            next unless cur

            Store.update_by_id(AiConversationStorage::TABLE, cur['id'],
                               messages: JSON.generate(cur['messages'] + [msg]), updatedAt: HttpHelpers.iso_now)
          end
        end

        def current_conversation(project_id, fallback)
          Store.pool? ? AiConversationStorage.find_conversation_by_id(project_id, fallback['id']) : fallback
        end
      end

      # CRUD handlers for @molecule/api-resource-ai-conversation (history, read, update, clear).
      module AiConversationCrud
        TABLE = AiConversationStorage::TABLE

        module_function

        def history(req, res)
          return unless AiConversation.ensure_project_access?(req, res)

          conv = AiConversationStorage.find_conversation(req.params['projectId'])
          res.json({ 'messages' => conv ? conv['messages'] : [] })
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'conversation.error.historyFailed', 'Failed to load conversation history')
        end

        def read(req, res)
          return unless AiConversation.ensure_project_access?(req, res)

          conv = AiConversationStorage.find_conversation(req.params['projectId'])
          return not_found(res) unless conv

          res.json(conv)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'conversation.error.readFailed', 'Failed to read conversation')
        end

        def update(req, res)
          return unless AiConversation.ensure_project_access?(req, res)
          return invalid_context(res) if invalid_context_body?(req.body)

          conv = apply_context_update(req.params['projectId'], req.body)
          return not_found(res) unless conv

          AiConversationStorage.track_event('conversation.context_updated',
                                            projectId: req.params['projectId'], conversationId: conv['id'])
          res.json(conv)
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'conversation.error.updateFailed', 'Failed to update conversation')
        end

        def clear(req, res)
          return unless AiConversation.ensure_project_access?(req, res)

          requested = requested_id(req)
          return res.status(204).end_response if invalid_requested_uuid?(requested)

          finish_clear(res, req.params['projectId'], delete_selected(req.params['projectId'], requested))
        rescue StandardError
          HttpHelpers.error_json(res, 500, 'conversation.error.clearFailed', 'Failed to clear conversation')
        end

        def not_found(res)
          HttpHelpers.error_json(res, 404, 'conversation.error.notFound', 'No conversation found')
        end

        def invalid_context_body?(body)
          body.is_a?(Hash) && body.key?('aiContext') && !body['aiContext'].is_a?(Hash)
        end

        def invalid_context(res)
          res.status(400).json({ 'error' => 'Invalid AI context', 'errorKey' => 'conversation.error.invalidContext' })
        end

        def apply_context_update(project_id, body)
          AiConversationStorage.with_project_conversation(project_id) do
            current = AiConversationStorage.find_conversation(project_id)
            next nil unless current

            data = { updatedAt: HttpHelpers.iso_now }
            data[:aiContext] = JSON.generate(body['aiContext']) if body.is_a?(Hash) && body.key?('aiContext')
            result = Store.update_by_id(TABLE, current['id'], data)
            result[:data] ? AiConversationStorage.decode_conversation(result[:data]) : nil
          end
        end

        def requested_id(req)
          raw = req.query['conversationId']
          raw.is_a?(String) && !raw.empty? ? raw : nil
        end

        def invalid_requested_uuid?(requested)
          requested && Store.pool? && !HttpHelpers::UUID_RE.match?(requested)
        end

        def delete_selected(project_id, requested)
          AiConversationStorage.with_project_conversation(project_id) do
            selection = select_for_clear(project_id, requested)
            Store.delete_by_id(TABLE, selection[:conversation]['id']) if selection[:conversation]
            selection
          end
        end

        def select_for_clear(project_id, requested)
          return select_by_id(project_id, requested) if requested

          where = [{ field: 'projectId', operator: '=', value: project_id }]
          rows = Store.find_many(TABLE, where:, limit: 2)
          rows.length > 1 ? { ambiguous: true, conversation: nil } : { ambiguous: false, conversation: rows.first }
        end

        def select_by_id(project_id, requested)
          where = [{ field: 'id', operator: '=', value: requested },
                   { field: 'projectId', operator: '=', value: project_id }]
          { ambiguous: false, conversation: Store.find_one(TABLE, where) }
        end

        def finish_clear(res, project_id, selection)
          return ambiguous_clear(res) if selection[:ambiguous]

          conv = selection[:conversation]
          if conv
            AiConversationStorage.track_event('conversation.cleared',
                                              projectId: project_id, conversationId: conv['id'])
          end
          res.status(204).end_response
        end

        def ambiguous_clear(res)
          msg = 'conversationId is required when the project has more than one conversation'
          HttpHelpers.error_json(res, 400, 'conversation.error.idRequired', msg)
        end
      end

      # Port of @molecule/api-resource-ai-conversation (CRUD, SSE chat, and project-ownership auth).
      module AiConversation
        TABLE = AiConversationStorage::TABLE
        SCHEMA_SQL = AiConversationStorage::SCHEMA_SQL
        ROUTES = [
          { method: 'post', path: '/projects/:projectId/chat', handler: 'chat',
            middlewares: %w[authUser rateLimitChat] }.freeze,
          { method: 'get', path: '/projects/:projectId/chat', handler: 'history', middlewares: ['authUser'] }.freeze,
          { method: 'delete', path: '/projects/:projectId/chat', handler: 'clear', middlewares: ['authUser'] }.freeze
        ].freeze

        class << self
          def decode_conversation(row) = AiConversationStorage.decode_conversation(row)
          def find_conversation(project_id) = AiConversationStorage.find_conversation(project_id)
          def find_conversation_by_id(project_id, id) = AiConversationStorage.find_conversation_by_id(project_id, id)
          def with_project_conversation(project_id, &) = AiConversationStorage.with_project_conversation(project_id, &)

          def ensure_project_access?(req, res)
            user_id = HttpHelpers.session_user_id(res)
            return unauthorized?(res) unless user_id

            project = lookup_owned_project(req.params['projectId'], user_id)
            return forbidden?(res) unless project

            res.locals[:project] = project
            true
          end
          alias ensure_project_access ensure_project_access?

          def auth_user(req, res, &next_fn)
            next_fn&.call if ensure_project_access?(req, res)
          end

          def chat(req, res) = AiConversationChat.call(req, res)
          def history(req, res) = AiConversationCrud.history(req, res)
          def read(req, res) = AiConversationCrud.read(req, res)
          def update(req, res) = AiConversationCrud.update(req, res)
          def clear(req, res) = AiConversationCrud.clear(req, res)

          def request_handler_map
            { 'chat' => method(:chat), 'history' => method(:history), 'read' => method(:read),
              'update' => method(:update), 'clear' => method(:clear), 'authUser' => method(:auth_user) }
          end

          private

          def lookup_owned_project(project_id, user_id)
            Store.find_one('projects', [{ field: 'id', operator: '=', value: project_id },
                                        { field: 'userId', operator: '=', value: user_id }])
          rescue StandardError
            nil
          end

          def unauthorized?(res)
            HttpHelpers.error_json(res, 401, 'conversation.error.unauthorized', 'Unauthorized')
            false
          end

          def forbidden?(res)
            HttpHelpers.error_json(res, 403, 'conversation.error.forbidden', 'Access denied')
            false
          end
        end
      end
    end
  end
end
