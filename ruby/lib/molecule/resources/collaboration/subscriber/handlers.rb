# frozen_string_literal: true

require 'json'
require_relative 'utilities'

module Molecule
  module Resources
    module Collaboration
      module Subscriber
        # Internal persistence and validation helpers for subscriber handlers.
        module HandlerHelpers
          module_function

          def admin_session?(res)
            unless Support.session_user_id(res)
              Support.send_unauthorized(res)
              return false
            end
            return true if Utilities.subscriber_admin?(res)

            Support.send_error(res, 403, 'subscriber.error.forbidden', 'Admin access required to manage subscribers')
            false
          end

          def valid_subscription_input?(input, res)
            unless Utilities.subscriber_channel?(input['channel'])
              Support.send_error(res, 400, 'subscriber.error.invalidChannel',
                                 'channel must be one of: email, sms, webhook')
              return false
            end
            return true if input['address'].is_a?(String) && Utilities.valid_address?(input['channel'],
                                                                                      input['address'])

            Support.send_error(res, 400, 'subscriber.error.invalidAddress',
                               'address is not valid for the given channel')
            false
          end

          def find_duplicate(channel, address, topic)
            topic_cond = if topic.nil?
                           { field: 'topic',
                             operator: 'is_null' }
                         else
                           { field: 'topic', operator: '=', value: topic }
                         end
            Database.find_one(TABLE, [{ field: 'channel', operator: '=', value: channel },
                                      { field: 'address', operator: '=', value: address }, topic_cond])
          end

          def create_subscriber_row(input, topic, res)
            ct = Utilities.generate_token
            ut = Utilities.generate_token
            attrs = build_subscriber_attrs(input, topic, ct, ut)
            row = Database.create(TABLE, attrs)[:data]
            res.status(201).json({ 'subscriber' => Utilities.to_public_subscriber(row),
                                   'confirmToken' => ct, 'unsubscribeToken' => ut })
          end

          def build_subscriber_attrs(input, topic, confirm_token, unsubscribe_token)
            { channel: input['channel'], address: input['address'], topic:, status: 'pending',
              confirmToken: confirm_token, unsubscribeToken: unsubscribe_token,
              metadata: input['metadata'] ? JSON.generate(input['metadata']) : nil,
              confirmedAt: nil, unsubscribedAt: nil }
          end

          def transition_row(row, status, ts_field, res)
            now = Support.iso_now
            Database.update_by_id(TABLE, row['id'], { status:, ts_field => now, updatedAt: now })
            updated = row.merge('status' => status, ts_field.to_s => now, 'updatedAt' => now)
            res.status(200).json(Utilities.to_public_subscriber(updated))
          end

          def build_list_where(qry, res)
            where = []
            return nil unless append_channel_filter?(where, qry, res)
            return nil unless append_status_filter?(where, qry, res)

            if qry['topic'].is_a?(String) && !qry['topic'].empty?
              where << { field: 'topic', operator: '=',
                         value: qry['topic'] }
            end
            where
          end

          def append_channel_filter?(where, qry, res)
            return true unless qry.key?('channel') && !qry['channel'].nil?

            unless Utilities.subscriber_channel?(qry['channel'])
              Support.send_error(res, 400, 'subscriber.error.invalidChannel',
                                 'channel must be one of: email, sms, webhook')
              return false
            end
            where << { field: 'channel', operator: '=', value: qry['channel'] }
            true
          end

          def append_status_filter?(where, qry, res)
            return true unless qry.key?('status') && !qry['status'].nil?

            unless Utilities.subscriber_status?(qry['status'])
              Support.send_error(res, 400, 'subscriber.error.invalidStatus',
                                 'status must be one of: pending, confirmed, unsubscribed')
              return false
            end
            where << { field: 'status', operator: '=', value: qry['status'] }
            true
          end

          def render_list(where, page, limit, res)
            total = Database.count(TABLE, where)
            rows = Database.find_many(TABLE, where:, orderBy: [{ field: 'createdAt', direction: 'desc' }],
                                             limit:, offset: (page - 1) * limit)
            res.status(200).json({ 'data' => rows.map { |r| Utilities.to_public_subscriber(r) },
                                   'total' => total, 'page' => page, 'limit' => limit })
          end
        end

        # HTTP handlers for @molecule/api-resource-subscriber.
        module Handlers
          DEFAULT_LIMIT = 20
          MAX_LIMIT = 100

          module_function

          def subscribe(req, res)
            input = Support.normalize_hash(req.body)
            return unless HandlerHelpers.valid_subscription_input?(input, res)

            topic = input['topic'].is_a?(String) && !input['topic'].empty? ? input['topic'] : nil
            if HandlerHelpers.find_duplicate(input['channel'], input['address'], topic)
              return Support.send_error(res, 409, 'subscriber.error.alreadyExists',
                                        'A subscription already exists for this channel/address/topic')
            end
            HandlerHelpers.create_subscriber_row(input, topic, res)
          end

          def subscribe_as_admin(req, res)
            return unless HandlerHelpers.admin_session?(res)

            res.set_header('Cache-Control', 'no-store')
            subscribe(req, res)
          end

          def confirm(req, res)
            token = req.param('token')
            if token.to_s.empty?
              return Support.send_error(res, 400, 'subscriber.error.tokenRequired', 'Confirmation token is required')
            end

            process_confirm(Database.find_one(TABLE, [{ field: 'confirmToken', operator: '=', value: token }]), res)
          end

          def process_confirm(row, res)
            unless row
              return Support.send_error(res, 404, 'subscriber.error.invalidToken',
                                        'Invalid or expired confirmation token')
            end
            if row['status'] == 'unsubscribed'
              return Support.send_error(res, 409, 'subscriber.error.alreadyUnsubscribed',
                                        'This subscription has been unsubscribed')
            end
            return res.status(200).json(Utilities.to_public_subscriber(row)) if row['status'] == 'confirmed'

            HandlerHelpers.transition_row(row, 'confirmed', :confirmedAt, res)
          end

          def unsubscribe(req, res)
            token = req.param('token')
            if token.to_s.empty?
              return Support.send_error(res, 400, 'subscriber.error.unsubscribeTokenRequired',
                                        'Unsubscribe token is required')
            end

            process_unsubscribe(Database.find_one(TABLE, [{ field: 'unsubscribeToken', operator: '=', value: token }]),
                                res)
          end

          def process_unsubscribe(row, res)
            unless row
              return Support.send_error(res, 404, 'subscriber.error.unsubscribeTokenInvalid',
                                        'Invalid or expired unsubscribe token')
            end
            return res.status(200).json(Utilities.to_public_subscriber(row)) if row['status'] == 'unsubscribed'

            HandlerHelpers.transition_row(row, 'unsubscribed', :unsubscribedAt, res)
          end

          def list(req, res)
            return unless HandlerHelpers.admin_session?(res)

            where = HandlerHelpers.build_list_where(req.query, res)
            return unless where

            page = [Support.js_number_or(req.query['page'], 1).to_i, 1].max
            limit = Support.js_number_or(req.query['limit'], DEFAULT_LIMIT).to_i.clamp(1, MAX_LIMIT)
            HandlerHelpers.render_list(where, page, limit, res)
          end

          def read(req, res)
            return unless HandlerHelpers.admin_session?(res)

            id = req.param('id')
            if id.to_s.empty?
              return Support.send_error(res, 400, 'subscriber.error.idRequired',
                                        'Subscriber id is required')
            end

            row = Database.find_by_id(TABLE, id)
            return Support.send_error(res, 404, 'subscriber.error.notFound', 'Subscriber not found') unless row

            res.status(200).json(Utilities.to_public_subscriber(row))
          end

          def del(req, res)
            return unless HandlerHelpers.admin_session?(res)

            id = req.param('id')
            if id.to_s.empty?
              return Support.send_error(res, 400, 'subscriber.error.idRequired',
                                        'Subscriber id is required')
            end

            affected = Database.delete_by_id(TABLE, id)[:affected].to_i
            return Support.send_error(res, 404, 'subscriber.error.notFound', 'Subscriber not found') if affected.zero?

            res.status(204).finish
          end
        end
      end
    end
  end
end
