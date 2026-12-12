# frozen_string_literal: true

module Molecule
  # Threaded comments with sequential numbering and author hydration.
  class Database
    # Stores sequential integer identities for comments (`comment_numbers`).
    class CommentNumber < Record
      self.table_name = 'molecule_comment_numbers'

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: false) do |table|
          table.integer :number, null: false, index: { unique: true }
          table.string :comment_id, null: false, index: { unique: true }
        end
      end

      def self.allocate_for(comment_id)
        existing = find_by(comment_id:)
        return existing.number if existing

        next_num = (maximum(:number) || 0) + 1
        create!(number: next_num, comment_id:)
        next_num
      end
    end

    # Query and mutation service methods matching @molecule/api-resource-comment.
    module CommentService
      def create_comment(type, id, user_id, data)
        body = data[:body].to_s.strip
        raise ArgumentError, 'Comment body is required' if body.empty?

        guest = user_id ? nil : data[:authorName].to_s.strip
        raise ArgumentError, 'Author name is required for guest comments' if !user_id && guest.empty?

        write_numbered(type, id, user_id, { body:, parent_id: data[:parentId], author_name: guest })
      end

      alias create_numbered_comment create_comment

      def get_comment_by_id(comment_id)
        row = find_by(id: comment_id)
        row ? hydrate([row], numbered: false).first : nil
      end

      def get_comment_by_number(number)
        return nil unless number.is_a?(Integer) && number >= 1

        entry = CommentNumber.find_by(number:)
        return nil unless entry

        row = find_by(id: entry.comment_id)
        row ? hydrate([row], numbered: false).first.merge(number: entry.number) : nil
      end

      def number_comment(comment_id) = CommentNumber.allocate_for(comment_id)
      def comment_numbers(ids) = CommentNumber.where(comment_id: ids).pluck(:comment_id, :number).to_h

      def get_comments_by_resource(type, id, limit: 20, offset: 0, order: 'desc')
        dir = order == 'asc' ? :asc : :desc
        scope = where(target_type: type, target_id: id, parent_id: nil)
        rows = scope.order(created_at: dir).limit(limit).offset(offset).to_a
        { data: hydrate(rows), total: scope.count, limit:, offset: }
      end

      def get_replies(comment_id, limit: 20, offset: 0, order: 'asc')
        dir = order == 'desc' ? :desc : :asc
        scope = where(parent_id: comment_id)
        rows = scope.order(created_at: dir).limit(limit).offset(offset).to_a
        { data: hydrate(rows), total: scope.count, limit:, offset: }
      end

      def get_comment_count(type, id) = where(target_type: type, target_id: id).count

      def update_comment(comment_id, user_id, body)
        row = find_by(id: comment_id)
        return nil unless row&.user_id && row.user_id == user_id

        now = Time.now.utc
        row.update!(body: body.to_s.strip, edited_at: now, updated_at: [now, row.updated_at + 0.001].max)
        hydrate([row], numbered: false).first
      end

      def delete_comment?(comment_id, user_id)
        row = find_by(id: comment_id)
        return false unless row && can_delete?(row, user_id)

        transaction do
          CommentNumber.where(comment_id: row.id).delete_all
          row.destroy!
        end
        true
      end
      alias delete_comment delete_comment?

      private

      def write_numbered(type, id, user_id, attrs)
        transaction do
          return nil unless ResourceAccess.allowed?(type, id, :create, user_id)

          row = create!(target_type: type, target_id: id, user_id:, **attrs)
          num = CommentNumber.allocate_for(row.id)
          hydrate([row], numbered: false).first.merge(number: num)
        end
      end

      def can_delete?(row, user_id)
        return true if row.user_id && row.user_id == user_id

        ResourceAccess.allowed?(row.target_type, row.target_id, :moderate, user_id)
      end

      def hydrate(rows, numbered: true)
        return [] if rows.empty?

        nums = numbered ? comment_numbers(rows.map(&:id)) : {}
        authors = load_authors(rows.filter_map(&:user_id))
        rows.map { |row| decorate_row(row, nums[row.id], authors[row.user_id]) }
      end

      def load_authors(user_ids)
        return {} if user_ids.empty?

        loader = Bond.get('public-profiles')
        return loader.call(user_ids) if loader

        User.public_profiles(user_ids)
      end

      def decorate_row(row, num, author)
        out = row.public_fields
        out[:number] = num if num
        out[:author] = author if author
        out
      end
    end

    # A polymorphic threaded comment attached to any resource.
    class Comment < Record
      self.table_name = 'molecule_comments'
      extend CommentService

      def self.prepare(db)
        create_comments_table(db) unless db.table_exists?(table_name)
        { parent_id: :string, author_name: :string, edited_at: :datetime }.each do |col, type|
          db.add_column(table_name, col, type) unless db.column_exists?(table_name, col)
        end
        reset_column_information
      end

      def self.create_comments_table(db)
        db.create_table(table_name, id: :string) do |table|
          table.string :user_id, index: true
          table.string :target_type, :target_id, null: false
          table.string :parent_id, index: true
          table.string :author_name
          table.text :body, null: false
          table.datetime :edited_at
          table.index %i[target_type target_id]
          table.timestamps
        end
      end

      def public_fields
        { id:, resourceType: target_type, resourceId: target_id, userId: user_id,
          authorName: author_name, parentId: parent_id, body:, **timestamp_fields }
      end

      def timestamp_fields
        { editedAt: edited_at&.utc&.iso8601(3), createdAt: created_at.utc.iso8601(3),
          updatedAt: updated_at.utc.iso8601(3) }
      end
    end

    def comments = Comment
  end
end
