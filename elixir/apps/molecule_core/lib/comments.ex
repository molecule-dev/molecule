defmodule Molecule.Comment do
  use Ecto.Schema
  import Ecto.Query
  import Molecule.Database, only: [repo: 0]
  @primary_key {:id, :string, autogenerate: false}
  schema "molecule_comments" do
    field(:target, :string)
    field(:body, :string)
    field(:user_id, :string)
    timestamps(type: :utc_datetime_usec)
  end

  def create(user_id, target, body) do
    repo().insert!(%__MODULE__{
      id: Ecto.UUID.generate(),
      user_id: user_id,
      target: target,
      body: body
    })
  end

  def get(user_id, id), do: repo().get_by(__MODULE__, id: id, user_id: user_id)
  def update(comment, body), do: Ecto.Changeset.change(comment, body: body) |> repo().update!()
  def delete(comment), do: repo().delete!(comment)

  def count(user_id, target),
    do:
      repo().aggregate(
        from(c in __MODULE__, where: c.user_id == ^user_id and c.target == ^target),
        :count
      )
end
