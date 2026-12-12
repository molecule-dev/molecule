# frozen_string_literal: true

module Molecule
  # Target-scoped comments with owner-only edits and removal.
  class CommentsController < BaseController
    before_action :load_comment, only: %i[show update destroy]

    def index
      render json: scope.order(created_at: :asc).limit(100).map(&:public_fields)
    end

    def count
      render json: { count: scope.count }
    end

    def create
      return head :too_many_requests unless within_limit?
      return head :bad_request unless valid_body?

      comment = scope.create!(body: params[:body], user_id: @user.id)
      render json: comment.public_fields, status: :created
    end

    def within_limit?
      usage = Bond.require(:limiter).increment("comments:#{@user.id}", 1, expires_in: 60)
      response.set_header('RateLimit-Remaining', [100 - usage, 0].max.to_s)
      usage <= 100
    end
    private :within_limit?

    def show
      render json: @comment.public_fields
    end

    def update
      return head :bad_request unless valid_body?

      @comment.update!(body: params[:body])
      show
    end

    def destroy
      @comment.destroy!
      head :no_content
    end

    private

    def scope
      database.comments.where(target_type: params[:type], target_id: params[:target])
    end

    def valid_body?
      params[:body].is_a?(String) && params[:body].present? && params[:body].length <= 10_000
    end

    def load_comment
      @comment = database.comments.find_by(id: params[:id])
      return head :not_found unless @comment

      head :forbidden unless action_name == 'show' || @comment.user_id == @user.id
    end
  end
end
