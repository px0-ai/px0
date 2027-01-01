package main

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"px0/internal/ignore"
	"px0/internal/render"
	"px0/internal/symbols"
)

// Match carries the hit already split into the text before it, the matched
// text, and the text after. Sending offsets instead would force the client to
// reconcile Go byte indexes with UTF-16 string indexes, and would not survive
// the snipping we do to keep long lines readable in a narrow panel.
type Match struct {
	Line int    `json:"line"` // 1-based
	Pre  string `json:"pre"`
	Mid  string `json:"mid"`
	Post string `json:"post"`
	Def  bool   `json:"def,omitempty"` // line looks like a declaration
}

const (
	snipLead = 32  // start eliding once the match sits this far into the line
	snipKeep = 16  // runes of lead-in kept when we do elide
	snipMax  = 240 // cap on the whole snippet
)

// snip turns one raw line plus a byte range into a display-ready match,
// dropping indentation and keeping the match itself in view.
func snip(line []byte, from, to int) Match {
	if from < 0 {
		from = 0
	}
	if from > len(line) {
		from = len(line)
	}
	if to < from {
		to = from
	}
	if to > len(line) {
		to = len(line)
	}
	preBytes := bytes.TrimLeft(line[:from], " \t")
	midBytes := line[from:to]
	postBytes := bytes.TrimRight(line[to:], " \t")

	// Fast path: since utf8.RuneCount <= byte length, if byte lengths fit within
	// snipLead and snipMax, no rune counting or []rune slicing is needed.
	if len(preBytes) <= snipLead && len(preBytes)+len(midBytes)+len(postBytes) <= snipMax {
		return Match{
			Pre:  string(preBytes),
			Mid:  string(midBytes),
			Post: string(postBytes),
		}
	}

	pre, mid, post := string(preBytes), string(midBytes), string(postBytes)
	preRunes := len(pre)
	if preRunes > snipLead {
		preRunes = utf8.RuneCountInString(pre)
		if preRunes > snipLead {
			r := []rune(pre)
			pre = "…" + string(r[preRunes-snipKeep:])
			preRunes = 1 + snipKeep
		}
	}
	midRunes := len(mid)
	if midRunes > snipMax {
		midRunes = utf8.RuneCountInString(mid)
		if midRunes > snipMax {
			mid = string([]rune(mid)[:snipMax]) + "…"
			midRunes = snipMax + 1
		}
	} else if len(preBytes)+len(midBytes)+len(postBytes) > snipMax {
		midRunes = utf8.RuneCountInString(mid)
	}
	if budget := snipMax - preRunes - midRunes; budget > 0 {
		if len(post) > budget && utf8.RuneCountInString(post) > budget {
			post = string([]rune(post)[:budget]) + "…"
		}
	} else {
		post = ""
	}
	return Match{Pre: pre, Mid: mid, Post: strings.TrimRight(post, " \t")}
}

// FileMatches groups all search hits found within a single file.
type FileMatches struct {
	Path    string  `json:"path"`    // Workspace-relative path to the file
	Matches []Match `json:"matches"` // List of snippet matches within this file
}

// SearchOpts specifies the configuration for a workspace text search query.
type SearchOpts struct {
	Query     string // Search string or regex pattern
	Regex     bool   // Interpret Query as regular expression
	Case      bool   // Case-sensitive search (if false, uses fast ASCII case folding)
	Word      bool   // Match whole words only (\b...\b)
	Glob      string // Optional glob or path filter (e.g. "*.go" or "src/")
	Exclude   string // Optional comma- or newline-separated globs to skip (e.g. "vendor/**, *.min.js")
	MaxFiles  int    // Maximum number of files to return hits from (defaults to 200)
	MaxPerFil int    // Maximum number of matches per file (defaults to 50)
	// classifyDefs marks hits whose line looks like a declaration of Query.
	classifyDefs bool
}

const searchFileCap = 8 << 20 // do not grep blobs (cap at 8MB)

// searcher compiles search options into precomputed patterns, byte slices,
// and glob rules for high-speed parallel file grepping.
type searcher struct {
	opts      SearchOpts
	re        *regexp.Regexp            // nil for the literal fast path
	lit       []byte                    // literal needle (or prefilter), already case-folded if needed
	glob      *ignore.Rule              // include filter, nil when every file is in scope
	exclude   []ignore.Rule             // exclusion filters, checked before file I/O
	defRes    map[string]*regexp.Regexp // legacy precompiled map (if set)
	defQueryQ string                    // quoted identifier for lazy per-family decl regex compilation
	defMu     sync.Mutex
	defByFam  map[string]*regexp.Regexp
}

// newSearcher creates and pre-compiles regexes and literal needles for search execution.
func newSearcher(o SearchOpts) (*searcher, error) {
	s := &searcher{opts: o}
	if o.Glob != "" {
		// Match through the rule, not its regexp: a plain pattern such as
		// "server.go" or "web/app.js" is answered without one at all.
		if r, ok := ignore.CompilePattern(o.Glob); ok {
			s.glob = &r
		}
	}
	for _, pattern := range strings.FieldsFunc(o.Exclude, func(r rune) bool { return r == ',' || r == '\n' }) {
		if r, ok := ignore.CompilePattern(strings.TrimSpace(pattern)); ok {
			s.exclude = append(s.exclude, r)
		}
	}
	if o.Regex || o.Word {
		pat := o.Query
		if !o.Regex {
			pat = regexp.QuoteMeta(pat)
			n := o.Query
			if !o.Case {
				n = asciiLowerString(n)
			}
			s.lit = []byte(n)
		}
		if o.Word {
			pat = `\b(?:` + pat + `)\b`
		}
		if !o.Case {
			pat = "(?i)" + pat
		}
		re, err := regexp.Compile(pat)
		if err != nil {
			return nil, err
		}
		s.re = re
		if len(s.lit) == 0 && o.Case {
			if pfx, _ := re.LiteralPrefix(); pfx != "" {
				s.lit = []byte(pfx)
			}
		}
	} else {
		n := o.Query
		if !o.Case {
			n = asciiLowerString(n)
		}
		s.lit = []byte(n)
	}
	if o.classifyDefs && symbols.IdentRe.MatchString(o.Query) {
		s.defQueryQ = regexp.QuoteMeta(o.Query)
		s.defByFam = make(map[string]*regexp.Regexp, 4)
	}
	return s, nil
}

func (s *searcher) excluded(path string) bool {
	for i := range s.exclude {
		if s.exclude[i].Hit(path, false) {
			return true
		}
	}
	return false
}

func (s *searcher) defRegexForExt(ext string) *regexp.Regexp {
	if s.defRes != nil {
		return s.defRes[ext]
	}
	if s.defQueryQ == "" {
		return nil
	}
	fam := symbols.FamilyFor(ext)
	s.defMu.Lock()
	defer s.defMu.Unlock()
	if re, ok := s.defByFam[fam]; ok {
		return re
	}
	re := symbols.CompileDeclFamily(fam, s.defQueryQ)
	s.defByFam[fam] = re
	return re
}

// containsFoldASCII reports whether lit (already ASCII-lowercased) occurs in data
// under ASCII case-folding, without allocating or copying data.
func containsFoldASCII(data, lit []byte) bool {
	n := len(lit)
	if n == 0 {
		return true
	}
	if len(data) < n {
		return false
	}
	// Prefer a caseless byte in lit (e.g. '_', '.', '(', digits, whitespace) as
	// the SIMD IndexByte anchor so we only scan once per candidate position.
	anchor := 0
	for k := 0; k < n; k++ {
		if c := lit[k]; c < 'a' || c > 'z' {
			anchor = k
			break
		}
	}
	bA := lit[anchor]
	hasUpper := bA >= 'a' && bA <= 'z'
	var uA byte
	if hasUpper {
		uA = bA - ('a' - 'A')
	}
	limit := len(data) - n
	for i := 0; i <= limit; {
		sub := data[i+anchor : limit+1+anchor]
		var off int
		if !hasUpper {
			off = bytes.IndexByte(sub, bA)
			if off < 0 {
				return false
			}
		} else {
			// Scan for lowercase bA first via SIMD; only scan the prefix before off
			// for uppercase uA so we never scan past the first match.
			off = bytes.IndexByte(sub, bA)
			if off != 0 {
				subUp := sub
				if off > 0 {
					subUp = sub[:off]
				}
				if uOff := bytes.IndexByte(subUp, uA); uOff >= 0 {
					off = uOff
				}
			}
			if off < 0 {
				return false
			}
		}
		i += off
		match := true
		for k := 0; k < n; k++ {
			if k == anchor {
				continue
			}
			c := data[i+k]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != lit[k] {
				match = false
				break
			}
		}
		if match {
			return true
		}
		i++
	}
	return false
}

// workBuf holds the per-worker scratch that lets a search read and fold a whole
// tree without allocating once per file.
type workBuf struct {
	read  []byte
	lower []byte
}

// keepBuf is the largest scratch a worker holds on to between files. Reusing a
// buffer avoids an allocation per file, but a tree with a few huge files would
// otherwise leave every worker sitting on its largest read forever.
const keepBuf = 1 << 20

func (w *workBuf) release() {
	if cap(w.read) > keepBuf {
		w.read = nil
	}
	if cap(w.lower) > keepBuf {
		w.lower = nil
	}
}

// asciiLower folds A-Z in place into dst, leaving every other byte alone.
//
// Case-insensitive literal search deliberately folds ASCII only. bytes.ToLower
// applies full Unicode folding, which can change a string's byte length (U+0130
// lowercases from two bytes to one), and match offsets taken from the folded
// copy would then no longer line up with the original text. Use regex mode with
// "(?i)" when Unicode folding is what you want.
func asciiLower(dst *[]byte, src []byte) []byte {
	if cap(*dst) < len(src) {
		*dst = make([]byte, len(src)+len(src)/2)
	}
	d := (*dst)[:len(src)]
	for i, c := range src {
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		d[i] = c
	}
	return d
}

func asciiLowerString(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}

// readInto reads a whole file into the worker's buffer, growing it only when a
// bigger file comes along.
func readInto(path string, buf *[]byte, size int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if int64(cap(*buf)) < size+1 {
		*buf = make([]byte, size+1)
	}
	b := (*buf)[:0]
	for {
		if len(b) == cap(b) {
			b = append(b, 0)[:len(b)]
		}
		n, err := f.Read(b[len(b):cap(b)])
		b = b[:len(b)+n]
		if err != nil {
			*buf = b[:0]
			if err == io.EOF {
				return b, nil
			}
			return b, err
		}
	}
}

// scan finds every match in one file's bytes.
func (s *searcher) scan(data []byte, ext string, max int, w *workBuf) []Match {
	// Cheap whole-file reject before paying for full-file lowercasing or line splitting.
	if len(s.lit) > 0 {
		if s.opts.Case {
			if !bytes.Contains(data, s.lit) {
				return nil
			}
		} else {
			if !containsFoldASCII(data, s.lit) {
				return nil
			}
		}
	}

	hay := data
	if s.re == nil && !s.opts.Case {
		hay = asciiLower(&w.lower, data)
	}

	var out []Match
	lineNo, start := 1, 0
	var defRe *regexp.Regexp
	defReResolved := false
	getDefRe := func() *regexp.Regexp {
		if !defReResolved {
			defReResolved = true
			if s.opts.classifyDefs || s.defRes != nil {
				defRe = s.defRegexForExt(strings.ToLower(ext))
			}
		}
		return defRe
	}

	for start <= len(data) {
		end := bytes.IndexByte(data[start:], '\n')
		var lineEnd int
		if end < 0 {
			lineEnd = len(data)
		} else {
			lineEnd = start + end
		}
		line, hLine := data[start:lineEnd], hay[start:lineEnd]

		if s.re != nil {
			locs := s.re.FindAllIndex(line, max)
			if len(locs) > 0 {
				re := getDefRe()
				isDef := re != nil && re.Match(line)
				for _, l := range locs {
					m := snip(line, l[0], l[1])
					m.Line, m.Def = lineNo, isDef
					out = append(out, m)
					if len(out) >= max {
						return out
					}
				}
			}
		} else {
			off := 0
			i := bytes.Index(hLine, s.lit)
			if i >= 0 {
				re := getDefRe()
				isDef := re != nil && re.Match(line)
				for {
					m := snip(line, off+i, off+i+len(s.lit))
					m.Line, m.Def = lineNo, isDef
					out = append(out, m)
					if len(out) >= max {
						return out
					}
					off += i + len(s.lit)
					i = bytes.Index(hLine[off:], s.lit)
					if i < 0 {
						break
					}
				}
			}
		}
		if end < 0 {
			break
		}
		start = lineEnd + 1
		lineNo++
	}
	return out
}

// Search greps every indexed file in parallel.
func Search(ix *Index, o SearchOpts) ([]FileMatches, bool, error) {
	return SearchContext(context.Background(), ix, o)
}

// SearchContext greps every indexed file in parallel, aborting worker goroutines
// and returning immediately if ctx is cancelled.
func SearchContext(ctx context.Context, ix *Index, o SearchOpts) ([]FileMatches, bool, error) {
	if strings.TrimSpace(o.Query) == "" {
		return nil, false, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if o.MaxFiles == 0 {
		o.MaxFiles = 200
	}
	if o.MaxPerFil == 0 {
		o.MaxPerFil = 50
	}
	s, err := newSearcher(o)
	if err != nil {
		return nil, false, err
	}

	files := ix.Files()
	root := ix.Root()
	// Ignored files are never indexed, but find-in-file on an open one names it
	// exactly. Search that one file rather than finding nothing.
	if f, ok := unindexedTarget(root, files, o.Glob); ok {
		files = []FileEntry{f}
	}
	var (
		mu      sync.Mutex
		results []FileMatches
		hit     int32
		skipped int32
		wg      sync.WaitGroup
		jobs    = make(chan int, 512)
	)
	workers := runtime.NumCPU()
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := &workBuf{}
			for i := range jobs {
				if ctx.Err() != nil {
					continue // context cancelled: drain jobs and terminate quickly
				}
				f := &files[i]
				if f.Size == 0 || f.Size > searchFileCap {
					continue
				}
				if s.glob != nil && !s.glob.Hit(f.Path, false) {
					continue
				}
				if s.excluded(f.Path) {
					continue
				}
				if int(atomic.LoadInt32(&hit)) >= o.MaxFiles {
					atomic.StoreInt32(&skipped, 1)
					continue
				}
				data, err := readInto(filepath.Join(root, filepath.FromSlash(f.Path)), &w.read, f.Size)
				if err != nil || render.IsBinary(data) {
					continue
				}
				if ctx.Err() != nil {
					continue
				}
				var ext string
				if s.opts.classifyDefs || s.defRes != nil {
					ext = filepath.Ext(f.Path)
				}
				m := s.scan(data, ext, o.MaxPerFil, w)
				w.release()
				if len(m) == 0 {
					continue
				}
				atomic.AddInt32(&hit, 1)
				mu.Lock()
				results = append(results, FileMatches{Path: f.Path, Matches: m})
				mu.Unlock()
			}
		}()
	}

	for i := range files {
		select {
		case <-ctx.Done():
			break
		case jobs <- i:
		}
		if ctx.Err() != nil {
			break
		}
	}
	close(jobs)
	wg.Wait()

	if err := ctx.Err(); err != nil {
		return nil, false, err
	}

	sort.Slice(results, func(i, j int) bool { return results[i].Path < results[j].Path })
	truncated := atomic.LoadInt32(&skipped) != 0
	if len(results) > o.MaxFiles {
		results, truncated = results[:o.MaxFiles], true
	}
	return results, truncated, nil
}

// unindexedTarget reports the file a literal glob names when that file exists
// under root but is not in the index (because .gitignore excludes it). Wildcard
// globs, paths with "." or ".." segments, and anything but a regular file (a
// symlink included) are refused.
func unindexedTarget(root string, files []FileEntry, glob string) (FileEntry, bool) {
	rel := strings.TrimPrefix(glob, "/")
	if rel == "" || strings.ContainsAny(rel, "*?[!\\") || strings.HasSuffix(rel, "/") {
		return FileEntry{}, false
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return FileEntry{}, false
		}
	}
	i := sort.Search(len(files), func(i int) bool { return files[i].Path >= rel })
	if i < len(files) && files[i].Path == rel {
		return FileEntry{}, false // indexed: the normal path handles it
	}
	st, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil || !st.Mode().IsRegular() {
		return FileEntry{}, false
	}
	name := rel[strings.LastIndexByte(rel, '/')+1:]
	return FileEntry{
		Path: rel, Name: name, Size: st.Size(),
		Lower: strings.ToLower(rel), NameStart: len(rel) - len(name),
	}, true
}
