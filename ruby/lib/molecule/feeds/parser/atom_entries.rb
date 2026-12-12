# frozen_string_literal: true

module Molecule
  module Feeds
    # Atom links use rel attributes to distinguish pages, enclosures and the feed itself.
    module AtomEntries
      private

      def atom(root)
        feed = { title: text(root, 'title') || '', description: text(root, 'subtitle', 'summary'),
                 link: atom_link(root), feedUrl: atom_link(root, 'self'), author: atom_author(root),
                 language: attribute(root, 'xml:lang') || text(root, 'language'),
                 updatedAt: to_iso(text(root, 'updated')),
                 copyright: text(root, 'rights'), imageUrl: text(root, 'logo', 'icon'), format: 'atom-1.0' }
        { feed: feed.compact, items: children(root, 'entry').map { |item| atom_item(item) } }
      end

      def atom_link(node, rel = 'alternate')
        children(node, 'link').each do |link|
          next unless (attribute(link, 'rel') || 'alternate') == rel

          url = attribute(link, 'href') || value(link)
          return url if url
        end
        nil
      end

      def atom_author(node)
        person = children(node, 'author').first
        text(person, 'name', 'email') || value(person)
      end

      def atom_item(node)
        entry(title: text(node, 'title'), guid: text(node, 'id'), link: atom_link(node), author: atom_author(node),
              publishedAt: to_iso(text(node, 'published', 'issued')),
              updatedAt: to_iso(text(node, 'updated', 'modified')),
              summary: text(node, 'summary'), content: text(node, 'content'), **atom_media(node))
      end

      def atom_media(node)
        tags = children(node, 'category').filter_map do |cat|
          attribute(cat, 'term') || attribute(cat, 'label') || value(cat)
        end
        files = children(node, 'link').filter_map do |link|
          enclosure(link, 'href') if attribute(link, 'rel') == 'enclosure'
        end
        { categories: tags, enclosures: files }
      end
    end
  end
end
