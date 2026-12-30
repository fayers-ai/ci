default: lint biome test

lint:
    uv run ruff check .github
    uv run ruff format --check .github

biome:
    #!/usr/bin/env bash
    set -euo pipefail
    schema=$(jq -r '."$schema"' biome.json)
    if [[ ! $schema =~ ^https://biomejs\.dev/schemas/([0-9]+\.[0-9]+\.[0-9]+)/schema\.json$ ]]; then
        echo "biome.json \$schema must be https://biomejs.dev/schemas/X.Y.Z/schema.json, got: $schema" >&2
        exit 1
    fi
    npx --yes "@biomejs/biome@${BASH_REMATCH[1]}" check --error-on-warnings

test:
    node --test .github/actions/*/*.test.js .github/actions/*/*/*.test.js .github/scripts/*.test.js .github/scripts/*/*.test.js .github/scripts/*/*/*.test.js automation/*.test.js automation/*/*.test.js
