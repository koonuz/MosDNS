// SPDX-License-Identifier: GPL-3.0-only
//
// Regression test for 601-custom-add-forward-winner-total-metric.patch.

package fastforward

import (
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPatch601_WinnerTotalMetric(t *testing.T) {
	uw := newWrapper(0, UpstreamConfig{Tag: "AliDNS"}, "forward_local")
	reg := prometheus.NewRegistry()
	require.NoError(t, uw.registerMetricsTo(reg))

	uw.winnerTotal.Inc()

	mfs, err := reg.Gather()
	require.NoError(t, err)
	for _, mf := range mfs {
		if mf.GetName() != "winner_total" {
			continue
		}
		require.Len(t, mf.GetMetric(), 1)
		assert.EqualValues(t, 1, mf.GetMetric()[0].GetCounter().GetValue())
		labels := make(map[string]string)
		for _, lp := range mf.GetMetric()[0].GetLabel() {
			labels[lp.GetName()] = lp.GetValue()
		}
		assert.Equal(t, "AliDNS", labels["upstream"])
		assert.Equal(t, "forward_local", labels["tag"])
		return
	}
	t.Fatal("winner_total metric was not registered")
}
