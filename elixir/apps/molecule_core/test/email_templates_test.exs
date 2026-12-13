defmodule Molecule.EmailTemplatesTest do
  use ExUnit.Case
  alias Molecule.{EmailTemplates, Email, Bond}

  def deliver(_, msg) do
    send(self(), {:sent, msg})
    {:ok, %{accepted: [msg.to], rejected: []}}
  end

  defp json(v), do: Jason.decode!(Jason.encode!(v))

  test "published email defaults, override order, rendering contexts and delivery" do
    old = Bond.get("email")
    Email.set_transport({__MODULE__, []})

    on_exit(fn ->
      EmailTemplates.clear_registry()
      if old, do: Email.set_transport(old), else: Bond.unbond("email")
    end)

    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/templates.mjs", __DIR__)])
    ref = Jason.decode!(raw)
    assert EmailTemplates.keys() == ref["keys"]
    assert EmailTemplates.list_templates() == ref["defaults"]

    for row <- ref["cases"] do
      assert json(EmailTemplates.render_template(row["template"], row["variables"])) ==
               row["expected"]
    end

    custom = ref["custom"]
    [first, second | _] = ref["defaults"]
    EmailTemplates.register_template(custom)

    EmailTemplates.register_templates([
      Map.put(custom, "key", second["key"]),
      Map.put(custom, "defaultSubject", "Hey {{user}}")
    ])

    assert EmailTemplates.list_templates() == ref["overrides"]
    opts = Map.new(ref["options"], fn {key, v} -> {String.to_existing_atom(key), v} end)

    for {key, expected} <- Enum.zip(["custom", first["key"]], ref["messages"]) do
      assert {:ok, %{accepted: ["b@example.org"], rejected: []}} =
               EmailTemplates.send_template(key, opts)

      assert_received {:sent, actual}
      assert json(actual) == expected
    end

    assert_raise ArgumentError, ref["missing"], fn ->
      EmailTemplates.send_template("missing", opts)
    end

    EmailTemplates.clear_registry()
    assert EmailTemplates.list_templates() == ref["cleared"]
  end
end
