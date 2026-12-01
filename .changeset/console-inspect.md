---
'sandburg': patch
---

`console.log`, `console.error` and `util.inspect`/`util.format` in the runtime print values as Node does: an error with its stack, its own properties, `cause` and aggregated errors; `Map(1) { 'k' => 1 }`, `Set`, typed arrays, `<Buffer 01 02>`, class names (`User { name: 'x' }`), `[Object: null prototype]`, symbols, bigints and `-0`; functions and classes, circular references, getters, `util.inspect.custom`, depth and Node's line breaking; and every format specifier (`%s` of an object, `%i`, `%d`, `%f`, `%j`, `%o`, `%O`, `%c`). They printed many of these as `{}` or `[object Object]`, and errors without their stack. A promise prints as `Promise { <pending> }` whatever its state.
