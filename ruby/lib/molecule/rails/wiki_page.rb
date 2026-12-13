# frozen_string_literal: true

require_relative '../utilities/slug'

module Molecule
  # The application database stores wiki spaces and their page trees.
  class Database
    # Spaces are seeded by the application, with read access independent of ownership.
    class WikiSpace < Record
      self.table_name = 'molecule_wiki_spaces'

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :owner_id, null: false, index: true
          t.string :slug, null: false, index: { unique: true }
          t.string :name, null: false
          t.boolean :is_public, null: false, default: false
          t.string :visibility, default: 'private', null: false
          t.timestamps
        end
      end

      def self.accessible(user, write:)
        owned = where(owner_id: user)
        write ? owned : owned.or(where(is_public: true))
      end

      def pages = WikiPage.where(space_id: id)
    end

    # Serialize edits on the space row so concurrent reparenting cannot create cycles.
    class WikiPage < Record
      self.table_name = 'molecule_wiki_pages'
      class InvalidParent < StandardError
      end

      class Conflict < StandardError
      end
      SCHEMA = { fields: { title: 'text', body: 'text', space_id: 'keyword', slug: 'keyword', is_published: 'boolean' },
                 searchableFields: %w[title body], filterableFields: %w[space_id is_published] }.freeze

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :space_id, :slug, :title, null: false
          t.string :parent_id
          t.text :body, null: false, default: ''
          t.integer :position, null: false, default: 0
          t.boolean :is_published, null: false, default: false
          page_indexes(t)
          t.timestamps
        end
      end

      def self.page_indexes(table)
        table.index %i[space_id slug], unique: true
        table.index %i[space_id parent_id]
      end

      def self.visible(user, write:)
        where(space_id: WikiSpace.accessible(user, write:).select(:id))
      end

      def self.list(filters)
        where(filters.slice('parent_id', 'is_published')).order(:position, :created_at, :id)
      end

      def breadcrumbs
        trail = []
        current = self
        seen = Set.new
        while current && trail.size < 10 && seen.add?(current.id)
          trail.unshift(current.attributes.slice('id', 'slug', 'title'))
          current = current.parent_id && WikiPage.find_by(space_id:, id: current.parent_id)
        end
        trail
      end

      def write(fields)
        WikiSpace.find(space_id).with_lock do
          reload if persisted?
          apply_fields(fields)
          self.updated_at = Time.now.utc
          save!
        end
        index_page
        self
      end

      def apply_fields(fields)
        assign_attributes(fields.except('space_id'))
        self.slug ||= Slug.slugify(title, max_length: 120)
        raise Conflict if WikiPage.where(space_id:, slug:).where.not(id:).exists?

        validate_parent
      end

      def validate_parent
        seen = Set[id]
        cursor = parent_id
        while cursor
          raise InvalidParent unless seen.add?(cursor)

          parent = WikiPage.find_by(space_id:, id: cursor)
          raise InvalidParent unless parent

          cursor = parent.parent_id
        end
      end

      def remove_tree
        ids = WikiSpace.find(space_id).with_lock { delete_descendants }
        ids.each { |key| with_search { |search| search.delete('wiki_pages', key) } }
      end

      def delete_descendants
        seen = Set.new
        queue = [id]
        until queue.empty?
          key = queue.pop
          next unless seen.add?(key)

          queue.concat(child_ids(key))
        end
        WikiPage.where(space_id:, id: seen.to_a).delete_all
        seen
      end

      def child_ids(key)
        children = WikiPage.where(parent_id: key)
        children.where.not(space_id:).update_all(parent_id: nil)
        children.where(space_id:).pluck(:id)
      end

      def index_page
        with_search do |search|
          search.create_index('wiki_pages', SCHEMA)
          search.index('wiki_pages', id, attributes.slice(*SCHEMA[:fields].keys.map(&:to_s)))
        end
      end

      def with_search
        search = Bond.get(:search)
        yield search if search
      rescue StandardError
        nil # A search outage must not invalidate committed edits.
      end
    end

    def wiki_spaces = WikiSpace
    def wiki_pages = WikiPage
  end
end
