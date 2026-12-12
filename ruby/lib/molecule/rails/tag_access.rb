# frozen_string_literal: true

module Molecule
  # Only authenticated claims and explicit permission providers can grant administration.
  module TagAccess
    def self.admin?(claims)
      return false unless claims&.fetch('userId', nil).present?
      return true if admin_role?(claims)
      return true if admin_list?(claims)

      Bond.get(:permissions)&.can("user:#{claims['userId']}", 'manage', 'tag') == true
    rescue StandardError
      false
    end

    def self.admin_role?(claims) = claims['isAdmin'] == true || claims['role'] == 'admin'

    def self.admin_list?(claims)
      member?(claims['roles'], ['admin']) || member?(claims['permissions'], %w[admin tag:manage])
    end

    def self.member?(items, names) = items.is_a?(Array) && items.intersect?(names)

    def self.register(type, resolver) = Bond.bond('tag-ownership', type, resolver)
    def self.unregister(type) = Bond.unbond('tag-ownership', type)
    def self.clear = Bond.unbond_all('tag-ownership')
    def self.resolver(type) = Bond.get('tag-ownership', type)

    def self.allowed?(type, id, user)
      resolver(type)&.call(resourceType: type, resourceId: id, userId: user) == true
    rescue StandardError
      false
    end
  end
end
