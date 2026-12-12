# frozen_string_literal: true

require_relative '../utilities/slug'

module Molecule
  # Article storage and public projections.
  class Database
    # Reactions are unique per principal and resource.
    class Reaction < Record
      self.table_name = 'molecule_reactions'

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |table|
          table.string :resource_type, :resource_id, :user_id, :kind, null: false
          table.timestamps
          table.index %i[resource_type resource_id user_id kind], unique: true
        end
      end

      def public_fields
        { id:, resourceType: resource_type, resourceId: resource_id, userId: user_id, type: kind,
          createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3) }
      end

      class << self
        def add(type, id, viewer, kind)
          transaction do
            next unless ResourceAccess.allowed?(type, id, :create, viewer)

            find_or_create_reaction(type, id, viewer, kind)
          end
        end

        def find_or_create_reaction(type, id, viewer, kind)
          where(resource_type: type, resource_id: id).find_or_create_by!(user_id: viewer, kind:)
        rescue ActiveRecord::RecordNotUnique
          find_by!(resource_type: type, resource_id: id, user_id: viewer, kind:)
        end

        def remove(type, id, viewer, kind = nil)
          rows = user_reactions(type, id, viewer)
          clean = kind.is_a?(String) ? kind.strip : nil
          rows = rows.where(kind: clean) if clean.present?
          rows.delete_all
        end

        def user_reactions(type, id, viewer) = where(resource_type: type, resource_id: id, user_id: viewer)
        def counts(type, id) = where(resource_type: type, resource_id: id).group(:kind).count

        def summary(type, id, viewer)
          rows = where(resource_type: type, resource_id: id).order(:created_at).pluck(:kind, :user_id)
          mine = rows.filter_map { |kind, user| kind if user == viewer }
          { total: rows.size, counts: rows.map(&:first).tally, userReactions: mine }
        end
      end
    end
  end
end
