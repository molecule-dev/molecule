# Molecule API for Python

The Python runtime composes ASGI applications from the same package IDs and resource schemas as the TypeScript API. The [parity scorecard](PARITY.md) records the current implementation and evidence for each package.

Run the contract suite with `uv run --locked --extra postgresql pytest` from this directory. Set `MOLECULE_TEST_POSTGRESQL_URL` to a disposable database to exercise PostgreSQL. SQLite tests use temporary databases.

Run `python3 scripts/parity.py --check` from this directory to verify that the generated scorecard, package inventory, and bundled resource DDL match the source checkout. Run it without `--check` after updating the evidence or source inventory.
