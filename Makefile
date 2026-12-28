.PHONY: test test-isolated test-developer

test: test-isolated test-developer

test-isolated:
	node tests/isolated/run.cjs

test-developer:
	node tests/isolated/run.cjs --developer
