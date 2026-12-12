# frozen_string_literal: true

module Molecule
  # Persistent follow relations for the Rails database bond.
  class Database
    # The unique key also makes concurrent follow requests idempotent.
    class Follow < Record
      self.table_name = 'molecule_follows'

      def public_fields
        { id:, followerId: follower_id, targetType: target_type, targetId: target_id,
          createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3) }
      end

      class << self
        def prepare(db)
          return if db.table_exists?(table_name)

          db.create_table(table_name, id: :string) do |table|
            table.string :follower_id, :target_type, :target_id, null: false
            table.timestamps
            table.index %i[follower_id target_type target_id], unique: true
            table.index %i[target_type target_id]
          end
        end

        def follow(follower_id, target_type, target_id)
          find_or_create_by!(follower_id:, target_type:, target_id:)
        end

        def unfollow(follower_id, target_type, target_id)
          where(follower_id:, target_type:, target_id:).delete_all
          nil
        end

        def following?(follower_id, target_type, target_id)
          follower_id.present? && exists?(follower_id:, target_type:, target_id:)
        end

        def followed_ids(follower_id, target_type, ids)
          return Set.new if follower_id.blank? || ids.empty?

          where(follower_id:, target_type:, target_id: ids.uniq).pluck(:target_id).to_set
        end

        def follower_count(target_type, target_id) = where(target_type:, target_id:).count
        def following_count(follower_id) = where(follower_id:).count

        def followers(target_type, target_id, **)
          page(where(target_type:, target_id:), **)
        end

        def following(follower_id, **)
          page(where(follower_id:), **)
        end

        private

        def page(rows, limit: 20, offset: 0)
          data = rows.order(created_at: :desc).limit(limit).offset(offset).map(&:public_fields)
          { data:, total: rows.count, limit:, offset: }
        end
      end
    end

    def follows = Follow
  end
end
