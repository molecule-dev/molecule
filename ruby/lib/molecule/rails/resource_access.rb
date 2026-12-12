# frozen_string_literal: true

module Molecule
  # A named access bond can add targets without changing comments or reactions.
  module ResourceAccess
    def self.allowed?(type, id, action, viewer)
      policy = Bond.get('resource-access', type)
      return truthy?(policy.call(type, id, action, viewer)) if policy
      return article_accessible?(id, action, viewer) if %w[article articles].include?(type)

      wildcard = Bond.get('resource-access', '*')
      return truthy?(wildcard.call(type, id, action, viewer)) if wildcard

      Bond.get_all('resource-access').empty?
    end

    def self.article_accessible?(id, action, viewer)
      article = Bond.require(:database).articles
      row = article.find_by(id:) || article.find_by(slug: id)
      return false unless row

      article_allowed?(row, action, viewer)
    end

    def self.truthy?(value) = !value.nil? && value != false

    def self.article_allowed?(row, action, viewer)
      case action
      when :moderate then row.author_id == viewer
      when :create then row.status == 'published'
      when :read then row.status == 'published' || row.author_id == viewer
      else false
      end
    end
  end
end
