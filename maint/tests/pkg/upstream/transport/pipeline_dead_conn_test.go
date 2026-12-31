// SPDX-License-Identifier: GPL-3.0-only
//
// Regression test for 904-custom-fix-transport-pipeline-dead-conn.patch:
// short reply deadline while queries are pending, idle deadline otherwise.

package transport

import (
	"io"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

type deadlineRecorder struct {
	last  time.Duration
	calls int
}

func (d *deadlineRecorder) Read([]byte) (int, error)         { return 0, io.EOF }
func (d *deadlineRecorder) Write(p []byte) (int, error)      { return len(p), nil }
func (d *deadlineRecorder) Close() error                     { return nil }
func (d *deadlineRecorder) SetDeadline(time.Time) error      { return nil }
func (d *deadlineRecorder) SetWriteDeadline(time.Time) error { return nil }
func (d *deadlineRecorder) SetReadDeadline(t time.Time) error {
	d.last = time.Until(t)
	d.calls++
	return nil
}

func TestPatch904_ReplyTimeoutAndDeadlineTransitions(t *testing.T) {
	assert.Equal(t, 2500*time.Millisecond, waitingReplyTimeout,
		"reply deadline must stay well below forward's 5s query timeout")

	rec := &deadlineRecorder{}
	dc := &TraditionalDnsConn{
		c:           rec,
		idleTimeout: 60 * time.Second,
		queue:       make(map[uint32]chan *[]byte),
	}

	// First pending query arms the short reply deadline.
	qid, _ := dc.addQueueC()
	assert.InDelta(t, waitingReplyTimeout.Seconds(), rec.last.Seconds(), 0.2)
	assert.Equal(t, 1, rec.calls)

	// Reply consumed -> no more pending queries -> restore idle deadline.
	dc.popQueueC(qid)
	assert.InDelta(t, 60.0, rec.last.Seconds(), 0.2)

	// Query cancelled/deleted while pending -> restore idle deadline too.
	qid2, _ := dc.addQueueC()
	assert.InDelta(t, waitingReplyTimeout.Seconds(), rec.last.Seconds(), 0.2)
	dc.deleteQueueC(qid2)
	assert.InDelta(t, 60.0, rec.last.Seconds(), 0.2)

	// When idleTimeout is shorter than waitingReplyTimeout, use the former.
	dc.idleTimeout = time.Second
	assert.Equal(t, time.Second, dc.replyTimeout())
}
