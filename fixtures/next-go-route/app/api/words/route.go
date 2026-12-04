// A Next.js route handler written in Go: Turbopack builds it into a program, and Next.js runs
// that program and forwards the route's requests to it.
package route

import (
	"encoding/json"
	"io"
	"net/http"
	"runtime"
	"sort"
	"strings"
	"unicode"
)

type count struct {
	Word  string `json:"word"`
	Count int    `json:"count"`
}

type result struct {
	Words  int     `json:"words"`
	Unique int     `json:"unique"`
	Top    []count `json:"top"`
	Go     string  `json:"go"`
}

// GET says what runs the route.
func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"go": runtime.Version() + " on " + runtime.GOOS + "/" + runtime.GOARCH})
}

// POST counts the words of the request's body.
func POST(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	words := strings.FieldsFunc(strings.ToLower(string(body)), func(c rune) bool {
		return !unicode.IsLetter(c) && !unicode.IsNumber(c) && c != '\''
	})
	counts := map[string]int{}
	total := 0
	for _, word := range words {
		if word = strings.Trim(word, "'"); word != "" {
			counts[word]++
			total++
		}
	}
	top := make([]count, 0, len(counts))
	for word, n := range counts {
		top = append(top, count{word, n})
	}
	sort.Slice(top, func(i, j int) bool {
		if top[i].Count != top[j].Count {
			return top[i].Count > top[j].Count
		}
		return top[i].Word < top[j].Word
	})
	if len(top) > 5 {
		top = top[:5]
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(result{Words: total, Unique: len(counts), Top: top, Go: runtime.Version()})
}
