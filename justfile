default: lint

lint:
    uv run ruff check .github
    uv run ruff format --check .github
