# frozen_string_literal: true

require_relative '../utilities/slug'

module Molecule
  # Catalog and associations share the Rails application connection.
  class Database
    # Stable slugs survive display-name edits.
    class Tag < Record
      self.table_name = 'molecule_tags'
      has_many :links, class_name: 'Molecule::Database::TagLink', dependent: :delete_all, inverse_of: :tag

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :name, null: false
          t.string :slug, null: false, index: { unique: true }
          t.string :color
          t.text :description
          t.timestamps
        end
      end

      def self.add(name, body)
        slug = Slug.unique_slug(name, max_length: 255) { |value| exists?(slug: value) }
        create!(name: name.strip, slug:, color: body['color'], description: body['description'])
      end

      def self.popular(limit)
        left_joins(:links).group(:id, :name, :slug, :color).order(Arel.sql('COUNT(molecule_tag_links.id) DESC'), :name)
                          .limit(limit).pluck(:id, :name, :slug, :color, Arel.sql('COUNT(molecule_tag_links.id)'))
                          .map { |id, name, slug, color, count| { id:, name:, slug:, color:, count: count.to_i } }
      end

      def public_fields
        { id:, name:, slug:, color:, description:, createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3) }
      end

      def resources(type)
        scope = type.present? ? links.where(resource_type: type) : links
        scope.order(created_at: :desc).map(&:target)
      end
    end

    # Association identity is independent of the user who created the tag.
    class TagLink < Record
      self.table_name = 'molecule_tag_links'
      belongs_to :tag, class_name: 'Molecule::Database::Tag', inverse_of: :links

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :tag_id, :resource_type, :resource_id, null: false
          t.datetime :created_at, null: false
          t.index %i[tag_id resource_type resource_id], unique: true
          t.foreign_key Tag.table_name, column: :tag_id, on_delete: :cascade
        end
      end

      def target = { resourceType: resource_type, resourceId: resource_id, taggedAt: created_at.iso8601(3) }
      def public_fields = target.except(:taggedAt).merge(id:, tagId: tag_id, createdAt: created_at.iso8601(3))
    end

    def tags = Tag
    def tag_links = TagLink
  end
end
