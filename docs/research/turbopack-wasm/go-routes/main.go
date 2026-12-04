package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"runtime"
)

func main() {
	l, err := net.FileListener(os.NewFile(3, "listener"))
	if err != nil {
		panic(err)
	}
	fmt.Printf("\x1eNEXT_GO_READY:%s:%s\n", os.Getenv("__NEXT_GO_TOKEN"), os.Getenv("PORT"))
	http.Serve(l, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "hello from Go %s on %s/%s, path %s\n", runtime.Version(), runtime.GOOS, runtime.GOARCH, r.URL.Path)
	}))
}
