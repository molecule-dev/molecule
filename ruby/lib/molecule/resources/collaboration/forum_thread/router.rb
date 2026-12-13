# frozen_string_literal: true

require_relative '../router'
require_relative '../validator'
require_relative 'service'

module Molecule
  module Resources
    module Collaboration
      module ForumThread
        SORTS = %w[recent top pinned].freeze

        # Zod-compatible validation schemas for forum threads, replies, and votes.
        module Validation
          module_function

          def parse_create(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('title', required: true, min: 1, max: 255)
            parser.str('body', required: true, min: 1, max: 50_000)
            parser.str('category_id', uuid: true, nullable: true)
            parser.result
          end

          def parse_update(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('title', min: 1, max: 255)
            parser.str('body', min: 1, max: 50_000)
            parser.str('category_id', uuid: true, nullable: true)
            parser.enum('status', THREAD_STATUSES)
            parser.bool('is_pinned')
            parser.result
          end

          def parse_reply(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('body', required: true, min: 1, max: 20_000)
            parser.str('parent_reply_id', uuid: true, nullable: true)
            parser.result
          end

          def parse_vote(raw)
            obj, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless obj

            val = obj['value']
            Validator.add_issue(issues, 'value', 'invalid_union', 'Invalid input') unless [1, -1].include?(val)
            issues.empty? ? { success: true, data: { 'value' => val } } : { success: false, issues: }
          end

          def parse_list_query(raw)
            parser = SchemaParser.new(raw || {})
            return parser.result unless parser.valid_object?

            parser.int('page', min: 1, coerce: true, default: 1)
            parser.int('limit', min: 1, max: 100, coerce: true, default: 25)
            parser.str('category_id', uuid: true)
            parser.enum('status', THREAD_STATUSES)
            parser.enum('sort', SORTS)
            parser.result
          end
        end

        # Mounts public read and authenticated write forum-thread HTTP routes.
        module Routes
          module_function

          def mount_forum_thread_routes(router, is_moderator_for: nil)
            is_mod = is_moderator_for || ->(_uid) { false }
            mount_public_routes(router)
            mount_thread_writes(router, is_mod)
            mount_reply_routes(router, is_mod)
            mount_vote_routes(router)
          end

          def mount_public_routes(router)
            router.get('/', Validator.validate_query { |q| Validation.parse_list_query(q) }) do |req, res|
              res.json(Service.list_threads(req.query))
            end
            router.get('/:id') { |req, res| handle_get_thread(req, res) }
            router.get('/:id/replies') { |req, res| handle_list_replies(req, res) }
          end

          def mount_thread_writes(router, is_mod)
            router.post('/', Validator.validate_body do |b|
              Validation.parse_create(b)
            end) { |req, res| handle_create(req, res) }
            router.put('/:id', Validator.validate_body { |b| Validation.parse_update(b) }) do |req, res|
              handle_update_thread(req, res, is_mod)
            end
            router.delete('/:id') { |req, res| handle_delete_thread(req, res, is_mod) }
          end

          def mount_reply_routes(router, is_mod)
            router.post('/:id/replies', Validator.validate_body { |b| Validation.parse_reply(b) }) do |req, res|
              handle_create_reply(req, res)
            end
            router.delete('/replies/:replyId') { |req, res| handle_delete_reply(req, res, is_mod) }
          end

          def mount_vote_routes(router)
            vote_mw = Validator.validate_body { |b| Validation.parse_vote(b) }
            router.post('/replies/:replyId/vote', vote_mw) do |req, res|
              handle_vote(req, res, 'reply', 'replyId')
            end
            router.post('/:id/vote', vote_mw) do |req, res|
              handle_vote(req, res, 'thread', 'id')
            end
          end

          def handle_create(req, res)
            uid = Support.require_user(res)
            res.status(201).json(Service.create_thread(uid, req.body)) if uid
          end

          def handle_get_thread(req, res)
            thread = Service.get_thread(req.param('id'))
            return thread_not_found(res) unless thread

            Service.increment_view_count(thread['id'])
            res.json(thread)
          end

          def handle_list_replies(req, res)
            thread = Service.get_thread(req.param('id'))
            return thread_not_found(res) unless thread

            res.json(InteractionService.list_replies(thread['id']))
          end

          def handle_update_thread(req, res, is_mod)
            uid = Support.require_user(res)
            return unless uid

            thread = Service.update_thread(req.param('id'), uid, is_mod.call(uid), req.body)
            thread ? res.json(thread) : thread_not_found(res)
          end

          def handle_delete_thread(req, res, is_mod)
            uid = Support.require_user(res)
            return unless uid

            ok = Service.delete_thread?(req.param('id'), uid, is_mod.call(uid))
            ok ? res.status(204).finish : thread_not_found(res)
          end

          def handle_create_reply(req, res)
            uid = Support.require_user(res)
            return unless uid

            reply = InteractionService.create_reply(req.param('id'), uid, req.body)
            return res.status(201).json(reply) if reply

            res.status(400).json({ 'error' => I18n.t('thread.locked', default: 'Thread is closed for replies') })
          end

          def handle_delete_reply(req, res, is_mod)
            uid = Support.require_user(res)
            return unless uid

            ok = InteractionService.delete_reply?(req.param('replyId'), uid, is_mod.call(uid))
            ok ? res.status(204).finish : reply_not_found(res)
          end

          def handle_vote(req, res, target_type, param_name)
            uid = Support.require_user(res)
            return unless uid

            result = InteractionService.cast_vote(uid, target_type, req.param(param_name), req.body['value'])
            return res.json(result) if result

            target_type == 'thread' ? thread_not_found(res) : reply_not_found(res)
          end

          def thread_not_found(res)
            res.status(404).json({ 'error' => I18n.t('thread.notFound', default: 'Thread not found') })
          end

          def reply_not_found(res)
            res.status(404).json({ 'error' => I18n.t('reply.notFound', default: 'Reply not found') })
          end
        end
      end
    end
  end
end
