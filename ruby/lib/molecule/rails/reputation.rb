# frozen_string_literal: true

module Molecule
  # Persist public profile scores, the private event ledger and idempotent badge awards.
  class Database
    # Keep the event and the resulting score in one transaction on the user key.
    class Reputation < Record
      self.table_name = 'molecule_reputation_scores'
      DEFAULT_LEVEL_THRESHOLDS = [0, 100, 500, 1000, 5000].freeze

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.integer :score, :level, default: 0, null: false
          t.timestamps
        end
      end

      def self.compute_level(score, thresholds = DEFAULT_LEVEL_THRESHOLDS)
        [0, thresholds.take_while { |value| score >= value }.length - 1].max
      end

      def self.record_event(user_id, kind, delta, source = {})
        src = source || {}
        transaction do
          row = create_or_find_by!(id: user_id)
          row.lock!
          ReputationEvent.create!(user_id:, kind:, delta:, source_id: src['sourceId'] || src[:sourceId],
                                  metadata: src['metadata'] || src[:metadata])
          update_score!(row, delta)
        end
      end

      def self.update_score!(row, delta)
        row.score += delta
        row.level = compute_level(row.score)
        row.updated_at = Time.now.utc
        row.save!
        row.public_fields
      end

      def self.get_score(user_id)
        find_by(id: user_id)&.public_fields || { userId: user_id, score: 0, level: 0, updatedAt: Time.at(0).utc }
      end

      def self.get_events(user_id, limit = 50)
        ReputationEvent.where(user_id:).order(created_at: :desc).limit(limit).map(&:public_fields)
      end

      def self.award_badge(user_id, kind)
        Badge.find_or_create_by!(user_id:, kind:).public_fields
      rescue ActiveRecord::RecordNotUnique
        Badge.find_by!(user_id:, kind:).public_fields
      end

      def self.list_badges(user_id) = Badge.where(user_id:).order(created_at: :desc).map(&:public_fields)

      def self.revoke_badge(user_id, kind) # rubocop:disable Naming/PredicateMethod -- This operation deletes an award.
        removed = Badge.where(user_id:, kind:).delete_all
        removed.positive?
      end

      def public_fields = { userId: id, score:, level:, updatedAt: updated_at.utc }
    end

    # Only the score and badge list are available through public endpoints.
    class ReputationEvent < Record
      self.table_name = 'molecule_reputation_events'

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :user_id, :kind, null: false
          t.integer :delta, null: false
          t.string :source_id
          t.json :metadata
          t.timestamps
          t.index %i[user_id created_at]
        end
      end

      def public_fields
        { id:, userId: user_id, kind:, delta:, sourceId: source_id, metadata:, createdAt: created_at.utc }
      end
    end

    # An award retains its original date and identifier when retried.
    class Badge < Record
      self.table_name = 'molecule_badges'

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :user_id, :kind, null: false
          t.index %i[user_id kind], unique: true
          t.timestamps
        end
      end

      def public_fields = { id:, userId: user_id, kind:, awardedAt: created_at.utc }
    end

    def reputation = Reputation
  end
end
