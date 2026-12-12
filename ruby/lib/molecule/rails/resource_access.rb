# frozen_string_literal: true

module Molecule
  # A named access bond can add targets without changing comments or reactions.
  module ResourceAccess
    def self.allowed?(type, id, action, viewer)
      policy = Bond.get('resource-access', type)
      return policy.call(type, id, action, viewer) if policy
      return false unless %w[article articles].include?(type)

      article = Bond.require(:database).articles
      row = article.find_by(id:) || article.find_by(slug: id)
      return false unless row

      article_allowed?(row, action, viewer)
    end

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
