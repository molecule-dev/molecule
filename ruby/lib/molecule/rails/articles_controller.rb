# frozen_string_literal: true

require_relative 'article_input'
require_relative 'resource_controller'

module Molecule
  # Read access depends on publication status and the owner of the authenticated session.
  class ArticlesController < ResourceController
    DB_ERRORS = {
      'create' => ['article.error.createFailed', 'Failed to create article'],
      'show' => ['article.error.readFailed', 'Failed to read article'],
      'update' => ['article.error.updateFailed', 'Failed to update article'],
      'destroy' => ['article.error.deleteFailed', 'Failed to delete article'],
      'index' => ['article.error.listFailed', 'Failed to list articles'],
      'feed' => ['article.error.feedFailed', 'Failed to load feed'],
      'tags' => ['article.error.tagsFailed', 'Failed to load tags'],
      'favorite' => ['article.error.favoriteFailed', 'Failed to update favorite']
    }.freeze

    rescue_from ActiveRecord::ActiveRecordError, with: :db_error
    before_action :parse_article, only: %i[create update]
    before_action :load_article, only: %i[show update destroy favorite]
    before_action :require_owner, only: %i[update destroy]

    def create
      @article = articles.new(author_id: viewer)
      @article.apply(@input)
      render json: @article.present_for(viewer), status: :created
    end

    def show
      render json: @article.present_for(viewer)
    end

    def update
      @article.with_lock { @article.apply(@input) }
      show
    end

    def destroy
      @article.remove
      head :no_content
    end

    def favorite
      return not_found if @article.status == 'draft'

      @article.set_favorite(viewer, request.post?)
      show
    end

    def tags
      counts = articles.tag_counts
      limit = number(:limit)
      render json: limit ? counts.take([1, limit].max) : counts
    end

    def feed
      render_page(articles.feed(viewer))
    end

    def index
      status = query(:status) || 'published'
      return invalid(': Invalid option: expected one of "draft"|"published"|"all"') unless %w[draft published
                                                                                              all].include?(status)

      scope = articles.for_listing(viewer, query(:authorId) || query(:author), status)
      render_page(articles.filtered(scope, tag: query(:tag), search: query(:q), favorite: query(:favoritedBy)))
    end

    private

    def articles = database.articles
    def viewer = @user&.id
    def public_read? = %w[index show tags].include?(action_name)
    def query(key) = params[key].is_a?(String) ? params[key].strip.presence : nil
    def number(key) = query(key)&.[](/\A[+-]?\d+/)&.to_i

    def render_page(scope)
      limit = (number(:limit) || 20).clamp(1, 100)
      render json: articles.page(scope, viewer, limit:, offset: [0, number(:offset) || 0].max)
    end

    def parse_article
      @input = ArticleInput.new(request.request_parameters, create: action_name == 'create')
      invalid(@input.errors.join(', ')) if @input.errors.any?
    end

    def invalid(message)
      render json: { error: message, errorKey: 'article.error.validationFailed' }, status: :bad_request
    end

    def load_article
      @article = articles.visible_to(viewer).find_by(slug: params[:slug])
      not_found unless @article
    end

    def not_found = resource_error('article.error.notFound', 'Article not found', 404)

    def require_owner
      return if @article.author_id == viewer

      resource_error('article.error.notAuthor', 'Only the author can change this article', 403)
    end

    def db_error
      key, msg = DB_ERRORS.fetch(action_name, ['article.error.listFailed', 'Failed to list articles'])
      resource_error(key, msg, 500)
    end
  end
end
