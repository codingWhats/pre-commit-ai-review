.PHONY: setup review check test build clean

setup:
	bun install

review:
	bun run review

check:
	bun run check

test:
	bun test

build:
	bun run build

clean:
	rm -rf dist
