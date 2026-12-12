# frozen_string_literal: true

require_relative '../support'

module Molecule
  module Resources
    module MessagingBooking
      module Review
        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "reviews" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "resourceType" VARCHAR(255) NOT NULL,
            "resourceId" VARCHAR(255) NOT NULL,
            "userId" UUID NOT NULL,
            "rating" INTEGER NOT NULL CHECK ("rating" BETWEEN 1 AND 5),
            "title" VARCHAR(200) NOT NULL,
            "body" TEXT NOT NULL,
            "helpful" INTEGER NOT NULL DEFAULT 0 CHECK ("helpful" >= 0),
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE ("resourceType", "resourceId", "userId")
          );
          CREATE INDEX IF NOT EXISTS "idx_reviews_user" ON "reviews" ("userId");
          CREATE INDEX IF NOT EXISTS "idx_reviews_rating" ON "reviews" ("resourceType", "resourceId", "rating");
          CREATE TABLE IF NOT EXISTS "review_helpful" (
            "reviewId" UUID NOT NULL REFERENCES "reviews"("id") ON DELETE CASCADE,
            "userId" UUID NOT NULL,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY ("reviewId", "userId")
          );
          CREATE INDEX IF NOT EXISTS "idx_review_helpful_user" ON "review_helpful" ("userId");
        SQL

        # Review persistence, pagination, rating statistics and helpful votes.
        module Service
          TABLE = 'reviews'
          HELPFUL = 'review_helpful'

          module_function

          def create_review(type, id, user, data)
            attrs = Support.normalize_hash(data).slice('rating', 'title', 'body')
            Database.create(TABLE, attrs.merge('resourceType' => type, 'resourceId' => id, 'userId' => user,
                                               'helpful' => 0))[:data]
          end

          def get_reviews_by_resource(type, id, options = {})
            limit = options.fetch(:limit, 20)
            offset = options.fetch(:offset, 0)
            order = Support.order(options.fetch(:sort_by, 'createdAt') => options.fetch(:sort_direction, 'desc'))
            where = Support.where(resourceType: type, resourceId: id)
            data = Database.find_many(TABLE, where:, limit:, offset:, orderBy: order)
            { 'data' => data, 'total' => Database.count(TABLE, where), 'limit' => limit, 'offset' => offset }
          end

          def get_review_by_id(id) = Database.find_by_id(TABLE, id)

          def update_review(id, user, data)
            return unless Support.owned_row(TABLE, id, user, 'userId')

            attrs = Support.normalize_hash(data).slice('rating', 'title', 'body')
            Database.update_by_id(TABLE, id, attrs.merge('updatedAt' => DateSupport.iso_now))[:data]
          end

          def delete_review?(id, user)
            return false unless Support.owned_row(TABLE, id, user, 'userId')

            Database.delete_by_id(TABLE, id)
            true
          end

          class << self
            alias delete_review delete_review?
          end

          def get_average_rating(type, id)
            reviews = Database.find_many(TABLE, where: Support.where(resourceType: type, resourceId: id))
            ratings = reviews.map { |review| review['rating'] }
            distribution = (1..5).to_h { |rating| [rating.to_s, ratings.count(rating)] }
            average = ratings.empty? ? 0 : (ratings.sum.fdiv(ratings.size) * 10).round.fdiv(10)
            { 'average' => average, 'count' => ratings.size, 'distribution' => distribution }
          end

          def mark_helpful(id, user)
            Support.with_row_write(TABLE, id) do
              review = get_review_by_id(id)
              next unless review

              vote = { 'reviewId' => id, 'userId' => user }
              next if Database.find_one(HELPFUL, Support.where(vote))

              Database.create(HELPFUL, vote)
              Database.update_by_id(TABLE, id, { 'helpful' => review['helpful'] + 1 })
            end
            nil
          end
        end
      end
    end
  end
end
