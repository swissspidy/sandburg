---
'sandburg': patch
---

A dev script that starts an Express API before a slower page server shows the page, even when the API answers `GET /` with `res.send('API server running')`: Express sends any string as `text/html`, so an answer sent as HTML is the page only if its body has markup (a tag, a doctype or a comment), not plain text.
