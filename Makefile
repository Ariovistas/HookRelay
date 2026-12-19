.PHONY: install lint typecheck test check web demo serve bench screenshots docker compose-up compose-demo clean

install:        ## install server and dashboard dependencies
	npm ci
	npm --prefix dashboard ci

lint:           ## eslint over server, tests, scripts and dashboard
	npm run lint

typecheck:
	npm run typecheck
	npm --prefix dashboard run typecheck

test:
	npm test

check: lint typecheck test

web:            ## build the dashboard into public/
	npm run build:web

demo:           ## scripted end-to-end demo (exits 0 when every check passes)
	npm run demo

serve: web      ## demo server with dashboard on http://127.0.0.1:8080
	npm run demo:serve

bench:
	npm run bench

screenshots:    ## needs a running `make serve` and PyQt6-WebEngine
	xvfb-run -a python scripts/screenshots.py

docker:
	docker build -t hookrelay:local .

compose-up:
	docker compose up --build

compose-demo:
	docker compose --profile demo up --build demo

clean:
	rm -rf public dashboard/dist .data coverage
