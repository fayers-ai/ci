default: lint test

lint:
    uv run ruff check .github
    uv run ruff format --check .github

test:
    node --test .github/actions/*/*.test.js .github/actions/*/*/*.test.js .github/scripts/*.test.js .github/scripts/*/*.test.js automation/*.test.js automation/*/*.test.js
