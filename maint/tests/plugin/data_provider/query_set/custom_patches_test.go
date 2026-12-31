// SPDX-License-Identifier: GPL-3.0-only
//
// Regression tests for the fork's query_set custom patches:
// 9101 (TTL expiry), 9102 (HTTP API), 9103 (persist hits on shutdown),
// 9104 (configurable flush interval).

package query_set

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func TestCustom9101_TTLExpiry(t *testing.T) {
	p := filepath.Join(t.TempDir(), "query_set.txt")
	s, err := NewQuerySet(zap.NewNop(), &Args{File: p, TTL: 60})
	require.NoError(t, err)
	defer s.Close()

	require.NoError(t, s.Exec(context.Background(), newQCtx("fresh.com.")))
	require.NoError(t, s.Exec(context.Background(), newQCtx("stale.com.")))
	s.set.setLast("stale.com", nowSecs()-120)

	assert.True(t, s.matched("fresh.com"))
	assert.False(t, s.matched("stale.com"), "expired domain must not match")

	now := nowSecs()
	assert.True(t, isExpired(domainEntry{last: now - 60}, now, 60))
	assert.False(t, isExpired(domainEntry{last: now - 59}, now, 60))
	assert.False(t, isExpired(domainEntry{last: 1}, now, 0), "ttl<=0 means forever")

	_, err = NewQuerySet(zap.NewNop(), &Args{File: filepath.Join(t.TempDir(), "q.txt"), TTL: -1})
	assert.Error(t, err, "negative TTL must be rejected")
}

func TestCustom9102_HTTPAPI(t *testing.T) {
	s, _ := newTestSet(t)
	r := s.Router()

	do := func(method, target string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(method, target, nil))
		return rec
	}

	require.NoError(t, s.Exec(context.Background(), newQCtx("a.com.")))
	require.NoError(t, s.Exec(context.Background(), newQCtx("b.com.")))

	rec := do(http.MethodGet, "/status")
	require.Equal(t, http.StatusOK, rec.Code)
	var status map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &status))
	assert.Equal(t, true, status["ok"])
	assert.EqualValues(t, 2, status["entries"])

	rec = do(http.MethodGet, "/show?sort=domain&order=asc&limit=1&offset=0")
	require.Equal(t, http.StatusOK, rec.Code)
	var show struct {
		Total   int        `json:"total"`
		Entries []apiEntry `json:"entries"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &show))
	assert.Equal(t, 2, show.Total)
	require.Len(t, show.Entries, 1)
	assert.Equal(t, "a.com", show.Entries[0].Domain)

	rec = do(http.MethodPost, "/remove?domain=b.com.")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.False(t, s.matched("b.com"))

	rec = do(http.MethodPost, "/save")
	require.Equal(t, http.StatusOK, rec.Code)

	rec = do(http.MethodPost, "/flush")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.False(t, s.matched("a.com"))
}

func TestCustom9103_ClosePersistsHits(t *testing.T) {
	p := filepath.Join(t.TempDir(), "query_set.txt")
	s, err := NewQuerySet(zap.NewNop(), &Args{File: p})
	require.NoError(t, err)
	require.NoError(t, s.Exec(context.Background(), newQCtx("hit.com.")))
	s.flush()

	for i := 0; i < 3; i++ {
		assert.True(t, s.matched("hit.com"))
	}
	require.NoError(t, s.Close())

	var row string
	for _, l := range strings.Split(string(mustRead(t, p)), "\n") {
		if strings.HasPrefix(l, "hit.com|") {
			row = l
			break
		}
	}
	require.NotEmpty(t, row, "learned domain row must exist after Close")
	parts := strings.Split(row, "|")
	require.Len(t, parts, 4)
	assert.Equal(t, "3", parts[3], "Match hits must be persisted on graceful shutdown")
}

func TestCustom9104_FlushIntervalArg(t *testing.T) {
	for _, sec := range []int{0, 30, 300, 86400} {
		p := filepath.Join(t.TempDir(), "q.txt")
		s, err := NewQuerySet(zap.NewNop(), &Args{File: p, FlushInterval: sec})
		require.NoError(t, err, "FlushInterval=%d should be accepted", sec)
		require.NoError(t, s.Close())
	}
	for _, sec := range []int{-1, 1, 29, 86401} {
		p := filepath.Join(t.TempDir(), "q.txt")
		_, err := NewQuerySet(zap.NewNop(), &Args{File: p, FlushInterval: sec})
		assert.Error(t, err, "FlushInterval=%d should be rejected", sec)
	}
}
