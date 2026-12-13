# frozen_string_literal: true

require_relative '../validator'
require_relative 'service'

module Molecule
  module Resources
    module MessagingBooking
      # Review service and handler namespace.
      module Review
        # HTTP actions for resource reviews.
        module Handlers
          module_function

          def create(req, res)
            user = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless user

            type, id = resource_params(req)
            return missing_resource(res) unless type && id

            with_valid_body(req, res, required: true) do |body|
              res.status(201).json(Service.create_review(type, id, user, body))
            end
          rescue StandardError => e
            Support.operation_failed(res, 'review.error.createFailed', 'Failed to create review', e)
          end

          def list(req, res)
            type, id = resource_params(req)
            return missing_resource(res) unless type && id

            res.json(Service.get_reviews_by_resource(type, id, list_options(req.query)))
          rescue StandardError => e
            Support.operation_failed(res, 'review.error.listFailed', 'Failed to list reviews', e)
          end

          def list_options(query)
            sort = query['sortBy']
            direction = query['sortDirection']
            { limit: Support.clamp_limit(query['limit']), offset: Support.parse_offset(query['offset']),
              sort_by: %w[createdAt rating helpful].include?(sort) ? sort : 'createdAt',
              sort_direction: %w[asc desc].include?(direction) ? direction : 'desc' }
          end

          def average_rating(req, res)
            type, id = resource_params(req)
            return missing_resource(res) unless type && id

            res.json(Service.get_average_rating(type, id))
          rescue StandardError => e
            Support.operation_failed(res, 'review.error.ratingFailed', 'Failed to get rating statistics', e)
          end

          def read(req, res)
            id = req.param('reviewId')
            return missing_id(res) if id.to_s.empty?

            review = Service.get_review_by_id(id)
            review ? res.json(review) : Support.not_found(res)
          rescue StandardError => e
            Support.operation_failed(res, 'review.error.readFailed', 'Failed to read review', e)
          end

          def update(req, res)
            with_review(req, res) do |id, user|
              with_valid_body(req, res, required: false) do |body|
                review = Service.update_review(id, user, body)
                review ? res.json(review) : Support.not_found(res)
              end
            end
          rescue StandardError => e
            Support.operation_failed(res, 'review.error.updateFailed', 'Failed to update review', e)
          end

          def del(req, res)
            with_review(req, res) do |id, user|
              Service.delete_review(id, user) ? res.status(204).finish : Support.not_found(res)
            end
          rescue StandardError => e
            Support.operation_failed(res, 'review.error.deleteFailed', 'Failed to delete review', e)
          end

          def helpful(req, res)
            with_review(req, res) do |id, user|
              Service.mark_helpful(id, user)
              res.status(204).finish
            end
          rescue StandardError => e
            Support.operation_failed(res, 'review.error.helpfulFailed', 'Failed to mark review as helpful', e)
          end

          def with_review(req, res)
            user = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless user

            id = req.param('reviewId')
            return missing_id(res) if id.to_s.empty?

            yield id, user
          end

          def resource_params(req)
            %w[resourceType resourceId].map { |key| req.param(key) unless req.param(key).to_s.empty? }
          end

          def missing_id(res) = Support.send_error(res, 400, 'review.error.missingId', 'Review ID is required')

          def missing_resource(res)
            Support.send_error(res, 400, 'review.error.missingResource', 'Resource type and ID are required')
          end
        end

        # Zod-compatible review payloads.
        module Validation
          def with_valid_body(req, res, required:)
            parser = SchemaParser.new(req.body)
            if parser.valid_object?
              parser.int('rating', required:, min: 1, max: 5)
              parser.str('title', required:, min: 1, max: 200)
              parser.str('body', required:, min: 1, max: 10_000)
            end
            return yield parser.data if parser.result[:success]

            res.status(400).json({ 'error' => Support.format_issues(parser.issues),
                                   'errorKey' => 'review.error.validationFailed' })
          end
        end

        Handlers.extend(Validation)
      end
    end
  end
end
