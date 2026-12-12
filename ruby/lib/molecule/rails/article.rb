# frozen_string_literal: true

require_relative '../utilities/slug'

module Molecule
  # Article storage and public projections.
  class Database
    # Visibility predicates are applied before pagination, counting or tag aggregation.
    module ArticleQueries
      def visible_to(viewer)
        return where(status: 'published') unless viewer

        where(status: 'published').or(where(author_id: viewer))
      end

      def for_listing(viewer, author, status)
        own = own_scope?(viewer, author)
        return own ? where(author_id: viewer, status: 'draft') : none if status == 'draft'
        return where(author_id: viewer) if status == 'all' && own

        public_rows = where(status: 'published')
        author ? public_rows.where(author_id: author) : public_rows
      end

      def own_scope?(viewer, author) = viewer && (!author || author == viewer)

      def feed(viewer)
        authors = Follow.where(follower_id: viewer, target_type: 'user').select(:target_id)
        where(status: 'published', author_id: authors)
      end

      def favorites = Reaction.where(resource_type: 'article', kind: 'favorite')

      def tag_counts
        tags = where(status: 'published').pluck(:tag_list).flatten.tally
        tags.sort_by { |tag, count| [-count, tag.downcase, tag] }.map { |tag, count| { tag:, count: } }
      end

      def filtered(scope, tag:, search:, favorite:)
        scope = scope.where(id: favorites.where(user_id: favorite).select(:resource_id)) if favorite
        return scope unless tag || search

        scope.where(id: matching_ids(scope, tag, search))
      end

      def matching_ids(scope, tag, search)
        scope.select(:id, :title, :body, :description, :tag_list).filter_map do |row|
          next if tag && !row.tag_list.include?(tag)
          next if search && !row.matches?(search)

          row.id
        end
      end

      def page(scope, viewer, limit:, offset:)
        rows = scope.order(created_at: :desc, id: :desc).limit(limit).offset(offset).to_a
        actors = favorites.where(resource_id: rows.map(&:id)).pluck(:resource_id, :user_id).group_by(&:first)
        data = rows.map { |row| row.present_for(viewer, actors.fetch(row.id, []).map(&:last)) }
        { data:, total: scope.count, limit:, offset: }
      end
    end

    # Articles retain their original publication timestamp until they move back to draft.
    class Article < Record
      self.table_name = 'molecule_articles'
      extend ArticleQueries

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |table|
          table.string :slug, null: false, index: { unique: true }
          table.string :author_id, null: false, index: true
          table.string :status, null: false, default: 'published'
          content_columns(table)
        end
      end

      def self.content_columns(table)
        table.text :title, :body, null: false
        table.text :description, default: '', null: false
        table.json :tag_list, default: [], null: false
        table.json :metadata, default: {}, null: false
        table.datetime :published_at
        table.timestamps
      end

      def apply(input)
        new_slug = replace_slug?(input)
        assign_attributes(input.attrs)
        self.slug = unique_slug if new_slug
        stamp
        save!
      end

      def stamp
        time = [Time.now.utc, (updated_at || Time.at(0)) + 0.001].max
        self.updated_at = time
        self.created_at ||= time
        self.published_at = time if status == 'published' && !published_at
        self.published_at = nil if status == 'draft'
      end

      def matches?(query)
        [title, body, description, *tag_list].any? { |text| text.downcase.include?(query.downcase) }
      end

      def timestamps
        { publishedAt: published_at&.iso8601(3), createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3) }
      end

      def present_for(viewer, users = favorites.pluck(:user_id))
        data = { id:, slug:, title:, body:, description:, tagList: tag_list, authorId: author_id, status:,
                 **timestamps,
                 favoritesCount: users.length, favorited: users.include?(viewer) }
        data[:metadata] = metadata if metadata.present?
        data
      end

      def set_favorite(viewer, enabled)
        enabled ? favorites.find_or_create_by!(user_id: viewer) : favorites.where(user_id: viewer).delete_all
      end

      def remove
        self.class.transaction do
          Comment.where(target_type: %w[article articles], target_id: [id, slug]).delete_all
          Reaction.where(resource_type: %w[article articles], resource_id: [id, slug]).delete_all
          destroy!
        end
      end

      private

      def favorites = self.class.favorites.where(resource_id: id)

      def replace_slug?(input)
        return true if new_record?
        return false if input.preserve == true || (input.preserve == 'published' && published_at)

        input.attrs.key?(:title) && title != input.attrs[:title]
      end

      def unique_slug
        Slug.unique_slug(title, fallback: 'article') do |candidate|
          %w[feed tags].include?(candidate) || self.class.where.not(id: id).exists?(slug: candidate)
        end
      end
    end

    def articles = Article
    def reactions = Reaction
  end
end
