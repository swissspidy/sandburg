---
'sandburg': patch
---

A dev script that runs another script which sets environment variables (`"dev": "npm run serve"`, `"serve": "PORT=4123 node server.js"`, or `cross-env NODE_ENV=development node server.js`) starts the program with those variables: they were dropped, and the program got PORT=3000. Variables set on the dev script itself (`PORT=4000 npm run serve`) reach what it runs too. A command with a pipe, a redirection or an expansion (`node server.js | pino-pretty`, `PORT=$APP_PORT node server.js`), in the dev script or one it runs, runs through the shell instead of passing `|` or `$APP_PORT` to the program as arguments, and `node --watch-path src server.js` (and node's other options that take a value: `-C`, `--input-type`, `--env-file-if-exists`, …) starts server.js, not `src`.
