# frozen_string_literal: true

module Molecule
  # The application database owns private shipping and billing addresses.
  class Database
    # Serialize changes to the default address on the owning user row.
    class Address < Record
      self.table_name = 'molecule_addresses'
      FLAGS = { 'shipping' => :is_default_shipping, 'billing' => :is_default_billing }.freeze

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |table|
          table.string :user_id, null: false, index: true
          table.string :recipient_name, :line1, :city, :postal_code, :country_iso, null: false
          table.string :label, :line2, :region, :phone
          table.timestamps
          defaults(table)
        end
      end

      def self.defaults(table)
        FLAGS.each_value do |column|
          table.boolean column, default: false, null: false
          table.index :user_id, unique: true, where: "#{column} = TRUE", name: "address_#{column}"
        end
      end

      def self.list(owner)
        where(user_id: owner).order(is_default_shipping: :desc, is_default_billing: :desc, created_at: :desc)
                             .map(&:public_fields)
      end

      def self.default_for(owner, kind)
        find_by(user_id: owner, FLAGS.fetch(kind) => true)
      end

      def self.write(owner, id, fields)
        owner.with_lock do
          scope = where(user_id: owner.id)
          row = id ? scope.find_by(id:) : scope.new
          next unless row

          row.assign_attributes(fields)
          row.reset_other_defaults(scope)
          row.save!
          row
        end
      end

      def reset_other_defaults(scope)
        FLAGS.each_value do |column|
          next unless self[column] && will_save_change_to_attribute?(column)

          scope.where(column => true).where.not(id:).update_all(column => false)
        end
      end

      def public_fields
        attributes.transform_keys { |key| key.camelize(:lower) }.merge(
          'createdAt' => created_at.utc.iso8601(3), 'updatedAt' => updated_at.utc.iso8601(3)
        )
      end
    end

    def addresses = Address
  end
end
