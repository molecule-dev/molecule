# frozen_string_literal: true

module Molecule
  # The application database owns private bookmark folders.
  class Database
    # Folder names are not part of bookmark identity. Re-adding an item leaves its original folder intact.
    class Bookmark < Record
      self.table_name = 'molecule_bookmarks'

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |table|
          table.string :user_id, :resource_type, :resource_id, null: false
          table.string :folder
          table.timestamps
          table.index %i[user_id resource_type resource_id], unique: true
          table.index %i[user_id folder]
        end
      end

      def self.add(user_id, resource_type, resource_id, folder)
        find_or_create_by!(user_id:, resource_type:, resource_id:) { |record| record.folder = folder }
      end

      def self.folders(user_id)
        where(user_id:).distinct.pluck(:folder).compact.reject(&:empty?).sort
      end

      def self.page(user_id, type:, folder:, limit:, offset:)
        scope = where(user_id:)
        scope = scope.where(folder:) if folder.present?
        scope = scope.where(resource_type: type) if type.present?
        rows = scope.order(created_at: :desc).limit(limit).offset(offset)
        { data: rows.map(&:public_fields), total: scope.count, limit:, offset: }
      end

      def public_fields
        { id:, userId: user_id, resourceType: resource_type, resourceId: resource_id, folder:,
          createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3) }
      end
    end

    def bookmarks = Bookmark
  end
end
