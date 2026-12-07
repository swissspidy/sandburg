---
"sandburg": patch
---

Fix edge cases in page-check assertions, host readiness/rendering checks, and Turbopack/Go WASI builds: assertions now report results accurately across interactions, navigation, and cross-frame values; oversized check outputs report a blocking error; host rendering and input-readiness checks handle SVG, shadow DOM, and multi-document edge cases; and WASI helpers handle high memory addresses, Go build flags and embed patterns, and temporary file cleanup after failures.
